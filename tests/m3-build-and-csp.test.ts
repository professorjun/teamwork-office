import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const REQUIRED_PLUGIN_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "assets/logo.svg",
  "dist/server.mjs",
  "dist/hook.mjs",
  "dist/ui/index.html",
];

const KNOWN_SDK_URL_ALLOWLIST = [
  "http://[${",
  "https://json-schema.org/",
  "http://json-schema.org/",
  "https://github.com/modelcontextprotocol/",
  "https://*.example.com",
];

describe("M3 构建产物、严格 CSP 校验与隔离安装脚本测试", () => {
  it("构建产齐所有必需文件且单文件 UI 体积小于 10 MiB", () => {
    execFileSync(process.execPath, [path.join(ROOT_DIR, "scripts", "build.mjs")], {
      cwd: ROOT_DIR,
      stdio: "pipe",
    });

    const uiHtmlPath = path.join(ROOT_DIR, "dist", "ui", "index.html");
    const serverPath = path.join(ROOT_DIR, "dist", "server.mjs");
    const hookPath = path.join(ROOT_DIR, "dist", "hook.mjs");

    assert.equal(fs.existsSync(uiHtmlPath), true, "dist/ui/index.html 必须存在");
    assert.equal(fs.existsSync(serverPath), true, "dist/server.mjs 必须存在");
    assert.equal(fs.existsSync(hookPath), true, "dist/hook.mjs 必须存在");

    const htmlStat = fs.statSync(uiHtmlPath);
    assert.ok(htmlStat.size > 1024, "dist/ui/index.html 不得为空");
    assert.ok(
      htmlStat.size < 10 * 1024 * 1024,
      "dist/ui/index.html 必须小于 10 MiB",
    );
  });

  it("dist/ui/index.html 严格满足零外链 CSP（无外部 script/link/img/http/ws）", () => {
    const html = fs.readFileSync(
      path.join(ROOT_DIR, "dist", "ui", "index.html"),
      "utf8",
    );

    assert.match(html, /<style>[\s\S]+<\/style>/i, "必须内联 CSS 样式");
    assert.match(html, /<script>[\s\S]+<\/script>/i, "必须内联 JS 脚本");

    assert.equal(/<script\b[^>]*\bsrc\s*=/i.test(html), false, "禁止外部 script src");
    assert.equal(/<link\b[^>]*\bhref\s*=/i.test(html), false, "禁止外部 link href");
    assert.equal(/<iframe\b[^>]*\bsrc\s*=/i.test(html), false, "禁止外部 iframe");
    assert.equal(/@import\s+(?:url\s*\()?["']?https?:/i.test(html), false, "禁止 CSS @import");
    assert.equal(/url\s*\(\s*["']?https?:/i.test(html), false, "禁止 CSS 外部 url()");
    assert.equal(/wss?:\/\//i.test(html), false, "禁止 WebSocket 外链");

    const httpMatches = html.matchAll(/https?:\/\/[^\s"'`)]{0,80}/gi);
    for (const m of httpMatches) {
      const urlText = m[0];
      const allowed = KNOWN_SDK_URL_ALLOWLIST.some((prefix) =>
        urlText.startsWith(prefix),
      );
      assert.equal(
        allowed,
        true,
        `发现未允许的外部 HTTP(S) 字符串: ${urlText}`,
      );
    }
  });

  it("install.ps1 严格使用纯 ASCII 编码，兼容 PowerShell 5.1", () => {
    const ps1 = fs.readFileSync(path.join(ROOT_DIR, "install.ps1"), "utf8");
    for (let i = 0; i < ps1.length; i += 1) {
      const code = ps1.charCodeAt(i);
      assert.ok(
        code <= 127,
        `install.ps1 在索引 ${i} 发现非 ASCII 字符 (code=${code})`,
      );
    }
    assert.match(ps1, /scripts\\install\.mjs/);
  });

  it("scripts/install.mjs --dry-run 与 --target <tmpDir> 正确复制完整插件包且不触碰宿主 config.json", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "teamwork-m3-install-"));
    try {
      const hostConfigPath = path.join(tmpBase, "config.json");
      const originalHostConfig = '{"host":"antigravity","keep":true}\n';
      fs.writeFileSync(hostConfigPath, originalHostConfig, "utf8");

      const targetPluginDir = path.join(tmpBase, "plugins", "teamwork-office");

      // 先测试 --dry-run 不落盘
      execFileSync(
        process.execPath,
        [
          path.join(ROOT_DIR, "scripts", "install.mjs"),
          "--dry-run",
          "--target",
          targetPluginDir,
        ],
        { cwd: ROOT_DIR, stdio: "pipe" },
      );
      assert.equal(
        fs.existsSync(targetPluginDir),
        false,
        "--dry-run 不应创建目标目录",
      );

      // 真实安装到临时目录
      execFileSync(
        process.execPath,
        [
          path.join(ROOT_DIR, "scripts", "install.mjs"),
          "--target",
          targetPluginDir,
        ],
        { cwd: ROOT_DIR, stdio: "pipe" },
      );

      for (const rel of REQUIRED_PLUGIN_FILES) {
        const p = path.join(targetPluginDir, rel);
        assert.equal(fs.existsSync(p), true, `目标目录缺少 ${rel}`);
        assert.ok(fs.statSync(p).size > 0, `目标文件为空 ${rel}`);
      }

      assert.equal(
        fs.existsSync(path.join(targetPluginDir, "node_modules")),
        false,
        "安装包不得包含 node_modules",
      );
      assert.equal(
        fs.existsSync(path.join(targetPluginDir, "src")),
        false,
        "安装包不得包含 src 源码",
      );

      // 验证宿主 config.json 原封不动
      assert.equal(
        fs.readFileSync(hostConfigPath, "utf8"),
        originalHostConfig,
        "宿主 config.json 绝不能被修改",
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
