#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installPlugin, resolveInstallArgs } from "../scripts/install.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

function readPackageVersion() {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"),
    );
    return typeof pkg.version === "string" ? pkg.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

export function parseCliArgs(argv, homeDir = os.homedir()) {
  let command = "install";
  let showHelp = false;
  let showVersion = false;
  const passthrough = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help" || arg === "help") {
      showHelp = true;
    } else if (arg === "-v" || arg === "--version") {
      showVersion = true;
    } else if (arg === "uninstall" || arg === "--uninstall") {
      command = "uninstall";
    } else if (arg === "install") {
      command = "install";
    } else {
      passthrough.push(arg);
    }
  }

  const { targetDir, dryRun } = resolveInstallArgs(passthrough, homeDir);
  return { command, targetDir, dryRun, showHelp, showVersion };
}

export function uninstallPlugin(options = {}) {
  const targetDir =
    options.targetDir ??
    path.join(os.homedir(), ".gemini", "config", "plugins", "teamwork-office");
  const dryRun = Boolean(options.dryRun);
  const normalizedTarget = path.resolve(targetDir);

  // 安全护栏：仅允许删除名为 teamwork-office 或内含 teamwork-office plugin.json 的目录
  const baseName = path.basename(normalizedTarget);
  if (
    baseName === "config" ||
    baseName === "plugins" ||
    normalizedTarget === path.parse(normalizedTarget).root
  ) {
    throw new Error(`安全校验拒绝：非法卸载目录 ${normalizedTarget}`);
  }

  if (!fs.existsSync(normalizedTarget)) {
    return { targetDir: normalizedTarget, dryRun, removed: false };
  }

  let isTeamworkPluginDir = baseName === "teamwork-office";
  const manifestPath = path.join(normalizedTarget, "plugin.json");
  if (!isTeamworkPluginDir && fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (manifest && manifest.name === "teamwork-office") {
        isTeamworkPluginDir = true;
      }
    } catch {
      isTeamworkPluginDir = false;
    }
  }

  if (!isTeamworkPluginDir) {
    throw new Error(
      `安全校验拒绝：目标目录 ${normalizedTarget} 不是有效的 teamwork-office 插件目录`,
    );
  }

  if (dryRun) {
    return { targetDir: normalizedTarget, dryRun: true, removed: true };
  }

  fs.rmSync(normalizedTarget, { recursive: true, force: true });
  return { targetDir: normalizedTarget, dryRun: false, removed: true };
}

export function formatHelpText(version = readPackageVersion()) {
  return [
    `teamwork-office v${version} — Antigravity 像素风 /teamwork 多智能体可视化插件安装器`,
    "",
    "用法:",
    "  npx github:professorjun/teamwork-office [command] [options]",
    "  npx teamwork-office [command] [options]            (发布到 npmjs 后可用)",
    "",
    "命令:",
    "  install            一键安装插件到本地 Antigravity 插件目录（默认）",
    "  uninstall          安全卸载已安装的 teamwork-office 插件目录",
    "",
    "选项:",
    "  --dry-run          仅校验不写入或删除文件",
    "  --target <dir>     指定自定义插件安装目录（默认 ~/.gemini/config/plugins/teamwork-office）",
    "  -v, --version      显示版本号",
    "  -h, --help         显示帮助信息",
  ].join("\n");
}

export function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? ((line) => console.log(line));
  const stderr = io.stderr ?? ((line) => console.error(line));
  const homeDir = io.homeDir ?? os.homedir();
  const sourceRoot = io.sourceRoot ?? ROOT_DIR;

  const parsed = parseCliArgs(argv, homeDir);

  if (parsed.showVersion) {
    stdout(readPackageVersion());
    return 0;
  }

  if (parsed.showHelp) {
    stdout(formatHelpText());
    return 0;
  }

  try {
    if (parsed.command === "uninstall") {
      const res = uninstallPlugin({
        targetDir: parsed.targetDir,
        dryRun: parsed.dryRun,
      });
      if (!res.removed) {
        stdout(`[teamwork-office] 未发现已安装目录，无需卸载: ${res.targetDir}`);
      } else if (res.dryRun) {
        stdout(`[teamwork-office] Dry-run 校验通过，将卸载目录: ${res.targetDir}`);
      } else {
        stdout(`[teamwork-office] 已安全卸载插件目录: ${res.targetDir}`);
      }
      return 0;
    }

    const res = installPlugin({
      sourceRoot,
      targetDir: parsed.targetDir,
      dryRun: parsed.dryRun,
    });
    if (res.dryRun) {
      stdout(`[teamwork-office] Dry-run 校验通过，目标目录: ${res.targetDir}`);
      stdout(
        `[teamwork-office] 待安装文件 (${res.copiedFiles.length}): ${res.copiedFiles.join(", ")}`,
      );
    } else {
      stdout(`[teamwork-office] 插件安装完成 -> ${res.targetDir}`);
      stdout(
        `[teamwork-office] 已安装文件 (${res.copiedFiles.length}): ${res.copiedFiles.join(", ")}`,
      );
      stdout(
        "[teamwork-office] 提示：Antigravity 会自动发现新插件，请在右侧边栏 '+' 菜单或左侧全局视图打开「Teamwork 办公室」。",
      );
    }
    return 0;
  } catch (err) {
    stderr(
      `[teamwork-office] 执行失败: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename)
    );
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isExecutedDirectly()) {
  process.exitCode = runCli(process.argv.slice(2));
}
