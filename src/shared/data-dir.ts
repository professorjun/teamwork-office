import path from "node:path";

export const DEFAULT_PLUGIN_DATA_DIR_SEGMENTS = [
  ".gemini",
  "teamwork-office-data",
] as const;

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * 解析插件数据目录：
 * 1. CLI 参数 `--data-dir=...`（或 `--data-dir ...`）
 * 2. 环境变量 `PLUGIN_DATA`
 * 3. 默认回落 `path.join(homeDir, ".gemini", "teamwork-office-data")`
 */
export function resolvePluginDataDir(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg.startsWith("--data-dir=")) {
      const value = stripWrappingQuotes(arg.slice("--data-dir=".length));
      if (value.length > 0) {
        return value;
      }
    } else if (arg === "--data-dir" && i + 1 < argv.length) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        const value = stripWrappingQuotes(next);
        if (value.length > 0) {
          return value;
        }
      }
    }
  }

  const envValue = env.PLUGIN_DATA ? stripWrappingQuotes(env.PLUGIN_DATA) : "";
  if (envValue.length > 0) {
    return envValue;
  }

  return path.join(homeDir, ...DEFAULT_PLUGIN_DATA_DIR_SEGMENTS);
}
