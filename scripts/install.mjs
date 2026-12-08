import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

export const REQUIRED_PLUGIN_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "assets/logo.png",
  "assets/logo.svg",
  "dist/server.mjs",
  "dist/hook.mjs",
  "dist/ui/index.html",
];

export function resolveInstallArgs(argv, homeDir = os.homedir()) {
  let targetDir = path.join(
    homeDir,
    ".gemini",
    "config",
    "plugins",
    "teamwork-office",
  );
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--target" && argv[i + 1]) {
      targetDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--target=")) {
      targetDir = path.resolve(arg.slice("--target=".length));
    }
  }

  return { targetDir, dryRun };
}

export function installPlugin(options = {}) {
  const sourceRoot = options.sourceRoot ?? ROOT_DIR;
  const targetDir =
    options.targetDir ??
    path.join(os.homedir(), ".gemini", "config", "plugins", "teamwork-office");
  const dryRun = Boolean(options.dryRun);

  // 1. 校验源产物完整性
  const missing = [];
  for (const rel of REQUIRED_PLUGIN_FILES) {
    const srcPath = path.join(sourceRoot, rel);
    if (!fs.existsSync(srcPath)) {
      missing.push(rel);
      continue;
    }
    const stat = fs.statSync(srcPath);
    if (!stat.isFile() || stat.size <= 0) {
      missing.push(`${rel} (空文件或非普通文件)`);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `安装中止：缺少以下必需构建产物，请先执行 npm run build：\n- ${missing.join("\n- ")}`,
    );
  }

  // 安全检查：绝不允许指向 ~/.gemini/config 根目录或覆盖 config.json
  const normalizedTarget = path.resolve(targetDir);
  if (
    path.basename(normalizedTarget) === "config" ||
    path.basename(normalizedTarget) === "plugins"
  ) {
    throw new Error(`安全校验拒绝：非法目标目录 ${normalizedTarget}`);
  }

  if (dryRun) {
    return {
      targetDir: normalizedTarget,
      dryRun: true,
      copiedFiles: [...REQUIRED_PLUGIN_FILES],
    };
  }

  // 2. 复制插件包必需文件（不包含 node_modules 或源码）
  fs.mkdirSync(normalizedTarget, { recursive: true });
  const copiedFiles = [];

  for (const rel of REQUIRED_PLUGIN_FILES) {
    const srcPath = path.join(sourceRoot, rel);
    const destPath = path.join(normalizedTarget, rel);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);

    const destStat = fs.statSync(destPath);
    if (!destStat.isFile() || destStat.size <= 0) {
      throw new Error(`安装校验失败：目标文件异常 ${destPath}`);
    }
    copiedFiles.push(rel);
  }

  return {
    targetDir: normalizedTarget,
    dryRun: false,
    copiedFiles,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  try {
    const { targetDir, dryRun } = resolveInstallArgs(process.argv.slice(2));
    const result = installPlugin({ targetDir, dryRun });
    if (result.dryRun) {
      console.log(`[install] Dry-run 校验通过，目标目录: ${result.targetDir}`);
      console.log(`[install] 待安装文件 (${result.copiedFiles.length}): ${result.copiedFiles.join(", ")}`);
    } else {
      console.log(`[install] 插件安装完成 -> ${result.targetDir}`);
      console.log(`[install] 已安装文件 (${result.copiedFiles.length}): ${result.copiedFiles.join(", ")}`);
    }
  } catch (err) {
    console.error("[install] 安装失败:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}
