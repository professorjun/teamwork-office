import type {
  AgentLogEntry,
  AgentSnapshot,
  OfficeSnapshot,
  SessionTreeSummary,
  ToolTraceItem,
} from "./types.ts";

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const URL_CREDENTIALS_RE =
  /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/g;

const URL_SENSITIVE_QUERY_RE =
  /([?&](?:token|api_key|apikey|secret|access_token|refresh_token|id_token|client_secret|private_key|password|passwd|auth|csrf|signature|sig)=)[^&\s"'#<>]+/gi;

const API_KEY_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|live-|test-|demo-)?[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/g,
  /(?<![A-Za-z0-9_-])(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}\b/g,
  /(?<![A-Za-z0-9_-])xox[baprs]-[0-9A-Za-z-]{10,}/g,
];

const BEARER_TOKEN_RE = /(\bBearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

// 环境变量（全大写命名）与常见 Header / 驼峰 / 下划线敏感字段（支持 JSON 键名闭合引号，且在 & / # 处停止以免吞噬 URL 后续参数）
const ENV_UPPER_SECRET_RE =
  /(?<![A-Za-z0-9_-])([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|CSRF)[A-Z0-9_]*)(['"]?\s*[:=]\s*)(['"]?)([^\s'"\r\n,;}{&#]{6,})\3/g;

const HEADER_OR_CAMEL_SECRET_RE =
  /(?<![A-Za-z0-9_-])(x-(?:codeium|antigravity)-csrf-token|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|csrf[-_]?token|client[-_]?secret|private[-_]?key|password|passwd|credential|authorization)(['"]?\s*[:=]\s*)(['"]?)([^\s'"\r\n,;}{&#]{6,})\3/gi;

const FILE_URI_RE = /file:\/\/\/[^\s"'`<>)\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+/g;

// 带引号的 Windows 路径：允许路径目录中含合法中文与括号，但禁止出现 "空格+中文正文" 或 "空格+--" 参数（防止吞噬包含路径的自然语言整句）
const QUOTED_WIN_PATH_RE =
  /(["'`])([A-Za-z]:[\\/](?:(?!\s--)(?!\s[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])[^"'`\r\n])+?)\1/g;

// 裸 Windows 盘符路径：段内支持中文目录名与成对括号（如 Program Files (x86)），中间目录允许单个空格（但不允许空格接中文或 -），末段不允许空格；遇到标点、孤立括号、-- 开关即止
const WIN_ATOM =
  "(?:[^\\\\/:*?\"<>|\\r\\n\\s\\u3000-\\u303f\\uff00-\\uffef,;()]|\\([^\\\\/:*?\"<>|\\r\\n\\u3000-\\u303f\\uff00-\\uffef,;()]+\\))";
const BARE_WIN_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9_])[A-Za-z]:(?:[\\\\/]+(?:${WIN_ATOM}+(?: (?!-)(?![\\u4e00-\\u9fff])${WIN_ATOM}+)*))*(?:[\\\\/]+${WIN_ATOM}+)?[\\\\/]*`,
  "g",
);

const POSIX_PATH_RE =
  /(?<![A-Za-z0-9_:/\\])(?:~|\/(?:Users|home|var|etc|opt|tmp))\/(?:[^\s"'`<>),;|\u3000-\u303f\uff00-\uffef()]|\([^\s"'`<>),;|\u3000-\u303f\uff00-\uffef()]+\))+/g;

function extractBasename(rawPath: string): string {
  const normalized = rawPath.replace(/[\\/]+$/, "");
  if (!normalized || /^[A-Za-z]:$/.test(normalized)) {
    return "";
  }
  const parts = normalized.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) {
    return "";
  }
  const last = parts[parts.length - 1] ?? "";
  if (/^[A-Za-z]:$/.test(last)) {
    return "";
  }
  return last;
}

function formatRedactedPath(rawPath: string, prefix = "[PATH]"): string {
  const base = extractBasename(rawPath);
  return base.length > 0 ? `${prefix}/${base}` : prefix;
}

function replaceSecretValue(
  fullMatch: string,
  name: string,
  sep: string,
  quote: string,
  value: string,
): string {
  // 已在上游步骤脱敏或属于 Bearer 前导词时，保留原有精准脱敏标签
  if (/^\[REDACTED_/i.test(value) || /^Bearer$/i.test(value)) {
    return fullMatch;
  }
  return `${name}${sep}${quote}[REDACTED_SECRET]${quote}`;
}

/**
 * 对文本执行 6 类不可逆隐私脱敏。当 enabled === false 时原样返回。
 */
export function redactText(text: string, enabled: boolean): string {
  if (!enabled || text.length === 0) {
    return text;
  }

  let out = text;

  // 1. PEM 私钥块
  out = out.replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]");

  // 2. URL 凭据与敏感查询参数
  out = out.replace(URL_CREDENTIALS_RE, "$1[REDACTED_CRED]@");
  out = out.replace(URL_SENSITIVE_QUERY_RE, "$1[REDACTED_PARAM]");

  // 3. API Key / Token 前缀
  for (const pattern of API_KEY_PATTERNS) {
    out = out.replace(pattern, "[REDACTED_KEY]");
  }

  // 4. Bearer 与 JWT Token
  out = out.replace(BEARER_TOKEN_RE, "$1[REDACTED_TOKEN]");
  out = out.replace(JWT_RE, "[REDACTED_JWT]");

  // 5. 环境变量 / Header 密钥键值对
  out = out.replace(ENV_UPPER_SECRET_RE, replaceSecretValue);
  out = out.replace(HEADER_OR_CAMEL_SECRET_RE, replaceSecretValue);

  // 6. file:/// URI、带引号 Windows 路径、裸 Windows 路径、POSIX 绝对路径
  out = out.replace(FILE_URI_RE, (match) => {
    const inner = match.slice("file:///".length);
    return formatRedactedPath(inner, "file:///[PATH]");
  });

  out = out.replace(QUOTED_WIN_PATH_RE, (_match, quote: string, winPath: string) => {
    return `${quote}${formatRedactedPath(winPath)}${quote}`;
  });

  out = out.replace(BARE_WIN_PATH_RE, (match) => {
    // 必须包含至少一个斜杠，避免误匹配类似 "c:1" 的非路径片段
    if (!/[\\/]/.test(match)) {
      return match;
    }
    return formatRedactedPath(match);
  });

  out = out.replace(POSIX_PATH_RE, (match) => {
    return formatRedactedPath(match);
  });

  return out;
}

function redactSessionSummary(
  session: SessionTreeSummary,
  enabled: boolean,
): SessionTreeSummary {
  return {
    ...session,
    title: redactText(session.title, enabled),
    workspaceName: redactText(session.workspaceName, enabled),
  };
}

function redactLogEntry(entry: AgentLogEntry, enabled: boolean): AgentLogEntry {
  const base: AgentLogEntry = {
    ...entry,
    summary: redactText(entry.summary, enabled),
    detail: redactText(entry.detail, enabled),
  };
  if (entry.toolName !== undefined) {
    base.toolName = redactText(entry.toolName, enabled);
  }
  return base;
}

function redactToolTrace(trace: ToolTraceItem, enabled: boolean): ToolTraceItem {
  return {
    ...trace,
    name: redactText(trace.name, enabled),
    argsSummary: redactText(trace.argsSummary, enabled),
    error: trace.error === null ? null : redactText(trace.error, enabled),
  };
}

function redactAgentSnapshot(
  agent: AgentSnapshot,
  enabled: boolean,
): AgentSnapshot {
  return {
    ...agent,
    role: redactText(agent.role, enabled),
    typeName: redactText(agent.typeName, enabled),
    tokens: { ...agent.tokens },
    bubble: {
      mode: agent.bubble.mode,
      inText: redactText(agent.bubble.inText, enabled),
      toolText: redactText(agent.bubble.toolText, enabled),
      outText: redactText(agent.bubble.outText, enabled),
      loungeText: redactText(agent.bubble.loungeText, enabled),
    },
    logs: agent.logs.map((entry) => redactLogEntry(entry, enabled)),
    toolTraces: agent.toolTraces.map((trace) => redactToolTrace(trace, enabled)),
  };
}

/**
 * 对整个 OfficeSnapshot 执行不可变深拷贝脱敏，绝不修改入参原对象。
 */
export function redactSnapshot(
  snapshot: OfficeSnapshot,
  enabled: boolean,
): OfficeSnapshot {
  if (!enabled) {
    return snapshot;
  }

  const next: OfficeSnapshot = {
    schemaVersion: snapshot.schemaVersion,
    generatedAt: snapshot.generatedAt,
    mode: snapshot.mode,
    redacted: true,
    activeSession:
      snapshot.activeSession === null
        ? null
        : redactSessionSummary(snapshot.activeSession, true),
    sessions: snapshot.sessions.map((s) => redactSessionSummary(s, true)),
    agents: snapshot.agents.map((a) => redactAgentSnapshot(a, true)),
    deskCount: snapshot.deskCount,
  };

  if (snapshot.demoMeta !== undefined) {
    next.demoMeta = {
      ...snapshot.demoMeta,
      scenarioName: redactText(snapshot.demoMeta.scenarioName, true),
    };
  }

  return next;
}
