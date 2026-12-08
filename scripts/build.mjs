import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const DIST_DIR = path.join(ROOT_DIR, "dist");
const UI_DIST_DIR = path.join(DIST_DIR, "ui");

const MAX_UI_BYTES = 10 * 1024 * 1024;

const KNOWN_SDK_URL_ALLOWLIST = [
  "http://[${",
  "https://json-schema.org/",
  "http://json-schema.org/",
  "https://github.com/modelcontextprotocol/",
  "https://*.example.com",
];

function assertStrictCspAndSize(html) {
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes <= 0 || bytes >= MAX_UI_BYTES) {
    throw new Error(
      `UI 产物大小异常: ${bytes} bytes（必须 > 0 且 < ${MAX_UI_BYTES} bytes）`,
    );
  }

  const forbiddenPatterns = [
    { name: "外部 script src", re: /<script\b[^>]*\bsrc\s*=/i },
    { name: "外部 link href", re: /<link\b[^>]*\bhref\s*=/i },
    { name: "外部 iframe", re: /<iframe\b[^>]*\bsrc\s*=/i },
    { name: "外部 img src", re: /<img\b[^>]*\bsrc\s*=\s*["']?https?:/i },
    { name: "CSS @import", re: /@import\s+(?:url\s*\()?["']?https?:/i },
    { name: "CSS 外部 url()", re: /url\s*\(\s*["']?https?:/i },
    { name: "WS URL", re: /wss?:\/\//i },
  ];

  for (const item of forbiddenPatterns) {
    const match = html.match(item.re);
    if (match) {
      const idx = match.index ?? 0;
      const snippet = html.slice(Math.max(0, idx - 40), idx + 80);
      throw new Error(
        `CSP 校验失败，发现禁止的 ${item.name}: ${snippet}`,
      );
    }
  }

  const httpMatches = html.matchAll(/https?:\/\/[^\s"'`)]{0,80}/gi);
  for (const m of httpMatches) {
    const urlText = m[0];
    const allowed = KNOWN_SDK_URL_ALLOWLIST.some((prefix) =>
      urlText.startsWith(prefix),
    );
    if (!allowed) {
      throw new Error(`CSP 校验失败，发现未知 HTTP(S) 引用: ${urlText}`);
    }
  }

  return bytes;
}

async function buildUi() {
  const entry = path.join(ROOT_DIR, "src", "ui", "app.ts");
  const templatePath = path.join(ROOT_DIR, "src", "ui", "template.html");
  const stylesPath = path.join(ROOT_DIR, "src", "ui", "styles.css");

  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    target: ["es2022"],
    minify: true,
    legalComments: "none",
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  });

  const jsCode = result.outputFiles[0]?.text ?? "";
  if (!jsCode) {
    throw new Error("esbuild 未输出前端 JS 产物");
  }

  const cssRaw = fs.readFileSync(stylesPath, "utf8");
  const templateRaw = fs.readFileSync(templatePath, "utf8");

  const safeCss = cssRaw.replace(/<\/style>/gi, "<\\/style>");
  const safeJs = jsCode.replace(/<\/script>/gi, "<\\/script>");

  if (
    !templateRaw.includes("/*__INLINE_STYLE__*/") ||
    !templateRaw.includes("/*__INLINE_SCRIPT__*/")
  ) {
    throw new Error("template.html 缺少内联占位符 /*__INLINE_STYLE__*/ 或 /*__INLINE_SCRIPT__*/");
  }

  const html = templateRaw
    .replace("/*__INLINE_STYLE__*/", () => safeCss)
    .replace("/*__INLINE_SCRIPT__*/", () => safeJs);

  const bytes = assertStrictCspAndSize(html);

  fs.mkdirSync(UI_DIST_DIR, { recursive: true });
  const outPath = path.join(UI_DIST_DIR, "index.html");
  fs.writeFileSync(outPath, html, "utf8");

  return { outPath, bytes };
}

async function buildNodeTarget(entryRel, outRel) {
  const entry = path.join(ROOT_DIR, entryRel);
  if (!fs.existsSync(entry)) {
    return null;
  }
  const outfile = path.join(ROOT_DIR, outRel);
  fs.mkdirSync(path.dirname(outfile), { recursive: true });

  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: ["node22"],
    external: ["node:*"],
    minify: false,
    legalComments: "none",
  });

  const stat = fs.statSync(outfile);
  return { outfile, bytes: stat.size };
}

export async function runBuild(options = {}) {
  const uiOnly = Boolean(options.uiOnly);
  const uiResult = await buildUi();

  let serverResult = null;
  let hookResult = null;

  if (!uiOnly) {
    serverResult = await buildNodeTarget(
      path.join("src", "server", "mcp-server.ts"),
      path.join("dist", "server.mjs"),
    );
    hookResult = await buildNodeTarget(
      path.join("src", "hook", "hook-handler.ts"),
      path.join("dist", "hook.mjs"),
    );
  }

  return {
    ui: uiResult,
    server: serverResult,
    hook: hookResult,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  const uiOnly = process.argv.includes("--ui-only");
  runBuild({ uiOnly })
    .then((summary) => {
      console.log(
        `[build] UI 单文件已生成: ${summary.ui.outPath} (${(summary.ui.bytes / 1024).toFixed(1)} KB, CSP 零外链通过)`,
      );
      if (summary.server) {
        console.log(
          `[build] MCP Server 已生成: ${summary.server.outfile} (${(summary.server.bytes / 1024).toFixed(1)} KB)`,
        );
      } else if (!uiOnly) {
        console.log("[build] 提示: src/server/mcp-server.ts 尚未就绪，跳过 dist/server.mjs");
      }
      if (summary.hook) {
        console.log(
          `[build] Hook 接收器已生成: ${summary.hook.outfile} (${(summary.hook.bytes / 1024).toFixed(1)} KB)`,
        );
      } else if (!uiOnly) {
        console.log("[build] 提示: src/hook/hook-handler.ts 尚未就绪，跳过 dist/hook.mjs");
      }
    })
    .catch((err) => {
      console.error("[build] 构建失败:", err);
      process.exitCode = 1;
    });
}
