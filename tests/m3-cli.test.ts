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
const CLI_PATH = path.join(ROOT_DIR, "bin", "cli.mjs");

function runCliProc(args: string[]): string {
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    cwd: ROOT_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("M3 npx CLI 安装与安全卸载 (bin/cli.mjs)", () => {
  it("支持 --help 与 --version 输出", () => {
    const helpOut = runCliProc(["--help"]);
    assert.match(helpOut, /npx github:professorjun\/teamwork-office/);
    assert.match(helpOut, /uninstall/);

    const verOut = runCliProc(["-v"]).trim();
    assert.match(verOut, /^\d+\.\d+\.\d+/);
  });

  it("支持隔离目录 --dry-run、真实安装、安全卸载，并拒绝误删非插件目录", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "teamwork-cli-test-"));
    try {
      const targetDir = path.join(tmpBase, "plugins", "teamwork-office");

      // dry-run 安装不落盘
      const dryOut = runCliProc(["--dry-run", "--target", targetDir]);
      assert.match(dryOut, /Dry-run 校验通过/);
      assert.equal(fs.existsSync(targetDir), false);

      // 真实安装
      const installOut = runCliProc(["install", "--target", targetDir]);
      assert.match(installOut, /插件安装完成/);
      assert.equal(fs.existsSync(path.join(targetDir, "plugin.json")), true);
      assert.equal(fs.existsSync(path.join(targetDir, "assets", "logo.png")), true);
      assert.equal(fs.existsSync(path.join(targetDir, "dist", "ui", "index.html")), true);

      // 安全卸载
      const uninstallOut = runCliProc(["uninstall", "--target", targetDir]);
      assert.match(uninstallOut, /已安全卸载插件目录/);
      assert.equal(fs.existsSync(targetDir), false);

      // 安全护栏：拒绝删除任意非 teamwork-office 目录
      const innocentDir = path.join(tmpBase, "important-user-data");
      fs.mkdirSync(innocentDir, { recursive: true });
      fs.writeFileSync(path.join(innocentDir, "keep.txt"), "safe", "utf8");
      assert.throws(
        () => runCliProc(["uninstall", "--target", innocentDir]),
        /安全校验拒绝/,
      );
      assert.equal(fs.existsSync(path.join(innocentDir, "keep.txt")), true);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
