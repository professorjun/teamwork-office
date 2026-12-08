import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolvePluginDataDir } from "../shared/data-dir.ts";
import type { HookEventName, HookEventRecord } from "../shared/types.ts";

export const MAX_HOOK_STDIN_BYTES = 1024 * 1024; // 1 MiB
export const MAX_EVENTS_PER_CONVERSATION = 200;

const VALID_HOOK_EVENT_NAMES: ReadonlySet<HookEventName> = new Set<HookEventName>([
  "SessionStart",
  "PreInvocation",
  "PreToolUse",
  "PostToolUse",
  "PostInvocation",
  "Stop",
]);

let fallbackSequence = 0;

export interface HookWritable {
  write(chunk: string): unknown;
}

export interface HookHandlerOptions {
  dataDir?: string;
  useSqlite?: boolean;
  now?: () => number;
  pid?: number;
  stdout?: HookWritable;
  stderr?: HookWritable;
}

export interface HookHandleResult {
  output: "{}";
  record: HookEventRecord | null;
  backend: "sqlite" | "json-file" | "none";
}

export interface PersistHookOptions {
  useSqlite?: boolean;
  pid?: number;
}

export interface ReadHookEventsOptions {
  conversationId?: string;
  limitPerConversation?: number;
  useSqlite?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeHookEventName(
  rawEventName?: string,
  payloadEventName?: string,
): HookEventName | null {
  const candidates = [rawEventName, payloadEventName];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") {
      continue;
    }
    const trimmed = candidate.trim();
    if (VALID_HOOK_EVENT_NAMES.has(trimmed as HookEventName)) {
      return trimmed as HookEventName;
    }
  }
  return null;
}

/**
 * 清洗 conversationId，防止路径穿越攻击。
 * 仅保留 `[a-zA-Z0-9_-]`，长度限制 1..80。
 */
export function sanitizeConversationId(cid: string): string {
  const cleaned = cid.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  if (cleaned.length === 0 || /^\.+$/.test(cleaned)) {
    return "unknown";
  }
  return cleaned;
}

function truncateSummary(text: string, maxLen = 160): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, maxLen - 1)}…`;
}

export function summarizeToolArgs(args: unknown): string {
  if (args === undefined || args === null) {
    return "";
  }
  if (typeof args === "string") {
    return truncateSummary(args, 160);
  }
  if (isPlainRecord(args)) {
    const preferredKeys = [
      "CommandLine",
      "commandLine",
      "Path",
      "path",
      "TargetFile",
      "AbsolutePath",
      "DirectoryPath",
      "Recipient",
      "Role",
      "TypeName",
      "Query",
      "query",
      "url",
      "Url",
    ];
    for (const key of preferredKeys) {
      const val = args[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return truncateSummary(`${key}=${val}`, 160);
      }
    }
    try {
      return truncateSummary(JSON.stringify(args), 160);
    } catch {
      return "[args]";
    }
  }
  try {
    return truncateSummary(JSON.stringify(args), 160);
  } catch {
    return "";
  }
}

/**
 * 从 stdin 载荷提取最小 HookEventRecord，绝不访问或打开 transcriptPath 等宿主文件。
 */
export function extractHookEventRecord(
  eventNameArg: string | undefined,
  payload: unknown,
  nowMs = Date.now(),
): HookEventRecord | null {
  const obj = isPlainRecord(payload) ? payload : {};
  const payloadEventName =
    typeof obj.hookEventName === "string" ? obj.hookEventName : undefined;
  const eventName = normalizeHookEventName(eventNameArg, payloadEventName);
  if (!eventName) {
    return null;
  }

  const rawCid =
    typeof obj.conversationId === "string" && obj.conversationId.trim().length > 0
      ? obj.conversationId.trim()
      : typeof obj.sessionId === "string" && obj.sessionId.trim().length > 0
        ? obj.sessionId.trim()
        : "unknown";

  const timestamp =
    typeof obj.timestamp === "number" && Number.isFinite(obj.timestamp)
      ? obj.timestamp
      : nowMs;

  const record: HookEventRecord = {
    id: `${timestamp}-${process.pid}-${++fallbackSequence}`,
    eventName,
    conversationId: rawCid,
    timestamp,
  };

  if (typeof obj.sessionId === "string" && obj.sessionId.trim().length > 0) {
    record.sessionId = obj.sessionId.trim();
  }

  if (isPlainRecord(obj.toolCall)) {
    if (typeof obj.toolCall.name === "string" && obj.toolCall.name.trim().length > 0) {
      record.toolName = obj.toolCall.name.trim();
    }
    const argsSummary = summarizeToolArgs(obj.toolCall.args);
    if (argsSummary.length > 0) {
      record.toolArgsSummary = argsSummary;
    }
  } else if (typeof obj.toolName === "string" && obj.toolName.trim().length > 0) {
    record.toolName = obj.toolName.trim();
  }

  if (eventName === "PostToolUse") {
    const errText =
      typeof obj.error === "string" ? obj.error.trim() : "";
    record.toolSuccess = errText.length === 0;
    if (errText.length > 0) {
      record.reason = truncateSummary(errText, 240);
    }
  }

  if (eventName === "Stop") {
    if (typeof obj.fullyIdle === "boolean") {
      record.fullyIdle = obj.fullyIdle;
    } else {
      record.fullyIdle = true;
    }
    if (typeof obj.terminationReason === "string" && obj.terminationReason.trim().length > 0) {
      record.reason = obj.terminationReason.trim();
    } else if (typeof obj.error === "string" && obj.error.trim().length > 0) {
      record.reason = truncateSummary(obj.error, 240);
    }
  } else if (
    typeof obj.reason === "string" &&
    obj.reason.trim().length > 0 &&
    !record.reason
  ) {
    record.reason = truncateSummary(obj.reason, 240);
  }

  if (Array.isArray(obj.workspacePaths) && typeof obj.workspacePaths[0] === "string") {
    record.workspacePath = obj.workspacePaths[0];
  } else if (typeof obj.cwd === "string" && obj.cwd.trim().length > 0) {
    record.workspacePath = obj.cwd;
  }

  return record;
}

async function openSqliteDatabase(dbPath: string, readOnly = false) {
  const sqliteModule = await import("node:sqlite");
  const DatabaseSync = sqliteModule.DatabaseSync;
  return readOnly
    ? new DatabaseSync(dbPath, { readOnly: true })
    : new DatabaseSync(dbPath);
}

function initHookEventsSchema(db: {
  exec(sql: string): unknown;
}): void {
  db.exec("PRAGMA busy_timeout=2000;");
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS hook_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_uid TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      event_name TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      session_id TEXT,
      tool_name TEXT,
      tool_args_summary TEXT,
      tool_success INTEGER,
      fully_idle INTEGER,
      reason TEXT,
      workspace_path TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_hook_events_cid_ts
      ON hook_events (conversation_id, timestamp DESC, id DESC);
  `);
}

function persistWithSqliteSync(
  record: HookEventRecord,
  dbPath: string,
  db: {
    exec(sql: string): unknown;
    prepare(sql: string): {
      run(...params: Array<string | number | null>): unknown;
    };
    close(): void;
  },
): void {
  void dbPath;
  initHookEventsSchema(db);
  db.exec("BEGIN IMMEDIATE;");
  try {
    const insertStmt = db.prepare(`
      INSERT INTO hook_events (
        event_uid, conversation_id, event_name, timestamp,
        session_id, tool_name, tool_args_summary, tool_success,
        fully_idle, reason, workspace_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertStmt.run(
      record.id ?? `${record.timestamp}-${process.pid}-${++fallbackSequence}`,
      record.conversationId,
      record.eventName,
      record.timestamp,
      record.sessionId ?? null,
      record.toolName ?? null,
      record.toolArgsSummary ?? null,
      record.toolSuccess === undefined ? null : record.toolSuccess ? 1 : 0,
      record.fullyIdle === undefined ? null : record.fullyIdle ? 1 : 0,
      record.reason ?? null,
      record.workspacePath ?? null,
    );

    const cleanupStmt = db.prepare(`
      DELETE FROM hook_events
      WHERE conversation_id = ?
        AND id NOT IN (
          SELECT id FROM hook_events
          WHERE conversation_id = ?
          ORDER BY timestamp DESC, id DESC
          LIMIT ?
        )
    `);
    cleanupStmt.run(
      record.conversationId,
      record.conversationId,
      MAX_EVENTS_PER_CONVERSATION,
    );

    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

async function cleanupOldFallbackFiles(
  cidDir: string,
  maxKeep: number,
): Promise<void> {
  try {
    const entries = await fsp.readdir(cidDir);
    const jsonFiles = entries.filter((name) => name.endsWith(".json")).sort();
    if (jsonFiles.length <= maxKeep + 20) {
      return;
    }
    const toRemoveCount = jsonFiles.length - maxKeep;
    const oldFiles = jsonFiles.slice(0, toRemoveCount);
    await Promise.all(
      oldFiles.map((fileName) =>
        fsp.unlink(path.join(cidDir, fileName)).catch(() => undefined),
      ),
    );
  } catch {
    // 容忍并发清理冲突
  }
}

async function persistToJsonFile(
  record: HookEventRecord,
  dataDir: string,
  pid: number,
): Promise<void> {
  const safeCid = sanitizeConversationId(record.conversationId);
  const cidDir = path.join(dataDir, "events", safeCid);
  await fsp.mkdir(cidDir, { recursive: true });

  fallbackSequence = (fallbackSequence + 1) % 1_000_000;
  const seqStr = String(fallbackSequence).padStart(6, "0");
  const tsStr = String(Math.trunc(record.timestamp)).padStart(13, "0");
  const fileName = `${tsStr}-${pid}-${seqStr}.json`;
  const filePath = path.join(cidDir, fileName);

  await fsp.writeFile(filePath, JSON.stringify(record), "utf8");
  await cleanupOldFallbackFiles(cidDir, MAX_EVENTS_PER_CONVERSATION);
}

/**
 * 并发安全落盘 Hook 事件：
 * 1. 首选 node:sqlite WAL 单事务插入并清理超过 200 条的旧记录
 * 2. 不可用或抛错时降级写入独立单事件 JSON 文件
 */
export async function persistHookEvent(
  record: HookEventRecord,
  dataDir: string,
  options: PersistHookOptions = {},
): Promise<"sqlite" | "json-file"> {
  await fsp.mkdir(dataDir, { recursive: true });
  const useSqlite = options.useSqlite !== false;
  const pid = options.pid ?? process.pid;

  if (useSqlite) {
    const dbPath = path.join(dataDir, "hook-events.sqlite");
    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let db: Awaited<ReturnType<typeof openSqliteDatabase>> | null = null;
      try {
        db = await openSqliteDatabase(dbPath, false);
        persistWithSqliteSync(record, dbPath, db);
        return "sqlite";
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isBusy = /busy|locked/i.test(msg);
        if (isBusy && attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
          continue;
        }
        // 非锁定错误或重试耗尽时跳出循环，自动降级到独立 JSON 文件追加方案
        break;
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore close errors
          }
        }
      }
    }
  }

  await persistToJsonFile(record, dataDir, pid);
  return "json-file";
}

function rowToHookEventRecord(row: Record<string, unknown>): HookEventRecord | null {
  const eventName = normalizeHookEventName(
    typeof row.event_name === "string" ? row.event_name : undefined,
  );
  if (!eventName || typeof row.conversation_id !== "string") {
    return null;
  }
  const timestamp = Number(row.timestamp);
  if (!Number.isFinite(timestamp)) {
    return null;
  }

  const record: HookEventRecord = {
    id: typeof row.event_uid === "string" ? row.event_uid : undefined,
    eventName,
    conversationId: row.conversation_id,
    timestamp,
  };
  if (typeof row.session_id === "string" && row.session_id.length > 0) {
    record.sessionId = row.session_id;
  }
  if (typeof row.tool_name === "string" && row.tool_name.length > 0) {
    record.toolName = row.tool_name;
  }
  if (typeof row.tool_args_summary === "string" && row.tool_args_summary.length > 0) {
    record.toolArgsSummary = row.tool_args_summary;
  }
  if (row.tool_success === 0 || row.tool_success === 1) {
    record.toolSuccess = row.tool_success === 1;
  }
  if (row.fully_idle === 0 || row.fully_idle === 1) {
    record.fullyIdle = row.fully_idle === 1;
  }
  if (typeof row.reason === "string" && row.reason.length > 0) {
    record.reason = row.reason;
  }
  if (typeof row.workspace_path === "string" && row.workspace_path.length > 0) {
    record.workspacePath = row.workspace_path;
  }
  return record;
}

function pushRecordToMap(
  map: Map<string, HookEventRecord[]>,
  seenKeys: Set<string>,
  record: HookEventRecord,
): void {
  const dedupKey = record.id
    ? `${record.conversationId}::${record.id}`
    : `${record.conversationId}::${record.eventName}::${record.timestamp}::${record.toolName ?? ""}`;
  if (seenKeys.has(dedupKey)) {
    return;
  }
  seenKeys.add(dedupKey);
  const list = map.get(record.conversationId);
  if (list) {
    list.push(record);
  } else {
    map.set(record.conversationId, [record]);
  }
}

/**
 * 读取 PLUGIN_DATA 下 SQLite 与兜底 events/ 目录中的所有 Hook 实时事件。
 */
export async function readHookEvents(
  dataDir: string,
  options: ReadHookEventsOptions = {},
): Promise<Map<string, HookEventRecord[]>> {
  const result = new Map<string, HookEventRecord[]>();
  const seenKeys = new Set<string>();
  const limitPerConversation =
    options.limitPerConversation ?? MAX_EVENTS_PER_CONVERSATION;
  const useSqlite = options.useSqlite !== false;

  if (useSqlite) {
    const dbPath = path.join(dataDir, "hook-events.sqlite");
    if (fs.existsSync(dbPath)) {
      let db: Awaited<ReturnType<typeof openSqliteDatabase>> | null = null;
      try {
        db = await openSqliteDatabase(dbPath, true);
        db.exec("PRAGMA busy_timeout=1000;");
        const rows = options.conversationId
          ? db
              .prepare(
                `SELECT event_uid, conversation_id, event_name, timestamp, session_id,
                        tool_name, tool_args_summary, tool_success, fully_idle, reason, workspace_path
                 FROM hook_events
                 WHERE conversation_id = ?
                 ORDER BY timestamp DESC, id DESC
                 LIMIT ?`,
              )
              .all(options.conversationId, limitPerConversation)
          : db
              .prepare(
                `SELECT event_uid, conversation_id, event_name, timestamp, session_id,
                        tool_name, tool_args_summary, tool_success, fully_idle, reason, workspace_path
                 FROM hook_events
                 ORDER BY timestamp DESC, id DESC`,
              )
              .all();

        for (const row of rows) {
          if (!isPlainRecord(row)) {
            continue;
          }
          const rec = rowToHookEventRecord(row);
          if (rec) {
            pushRecordToMap(result, seenKeys, rec);
          }
        }
      } catch {
        // SQLite 锁竞争或损坏时静默回退到文件事件读取
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore close error
          }
        }
      }
    }
  }

  const eventsRoot = path.join(dataDir, "events");
  if (fs.existsSync(eventsRoot)) {
    try {
      const dirs = options.conversationId
        ? [sanitizeConversationId(options.conversationId)]
        : await fsp.readdir(eventsRoot);

      for (const dirName of dirs) {
        const cidDir = path.join(eventsRoot, dirName);
        let stat: fs.Stats | null = null;
        try {
          stat = await fsp.stat(cidDir);
        } catch {
          stat = null;
        }
        if (!stat || !stat.isDirectory()) {
          continue;
        }

        const files = (await fsp.readdir(cidDir))
          .filter((name) => name.endsWith(".json"))
          .sort()
          .slice(-limitPerConversation);

        for (const fileName of files) {
          try {
            const raw = await fsp.readFile(path.join(cidDir, fileName), "utf8");
            const parsed: unknown = JSON.parse(raw);
            if (!isPlainRecord(parsed)) {
              continue;
            }
            const eventName = normalizeHookEventName(
              typeof parsed.eventName === "string" ? parsed.eventName : undefined,
            );
            if (
              !eventName ||
              typeof parsed.conversationId !== "string" ||
              typeof parsed.timestamp !== "number"
            ) {
              continue;
            }
            if (
              options.conversationId &&
              parsed.conversationId !== options.conversationId
            ) {
              continue;
            }
            pushRecordToMap(
              result,
              seenKeys,
              parsed as unknown as HookEventRecord,
            );
          } catch {
            // 忽略单个损坏事件文件
          }
        }
      }
    } catch {
      // 忽略目录读取错误
    }
  }

  for (const [cid, list] of result.entries()) {
    list.sort((a, b) => a.timestamp - b.timestamp);
    if (list.length > limitPerConversation) {
      result.set(cid, list.slice(-limitPerConversation));
    }
  }

  return result;
}

export async function readStdinWithLimit(
  stream: NodeJS.ReadableStream,
  maxBytes = MAX_HOOK_STDIN_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let settled = false;

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      resolve({
        text: Buffer.concat(chunks).toString("utf8"),
        truncated,
      });
    };

    const onData = (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (totalBytes + buf.length > maxBytes) {
        truncated = true;
        finish();
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
    };

    const onEnd = () => finish();
    const onError = () => finish();

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}

export async function handleHookStdin(
  rawInput: string,
  eventNameArg?: string,
  options: HookHandlerOptions = {},
): Promise<HookHandleResult> {
  if (Buffer.byteLength(rawInput, "utf8") > MAX_HOOK_STDIN_BYTES) {
    return { output: "{}", record: null, backend: "none" };
  }

  let payload: unknown = {};
  const trimmed = rawInput.trim();
  if (trimmed.length > 0) {
    try {
      payload = JSON.parse(trimmed);
    } catch {
      return { output: "{}", record: null, backend: "none" };
    }
  }

  const nowMs = options.now ? options.now() : Date.now();
  const record = extractHookEventRecord(eventNameArg, payload, nowMs);
  if (!record) {
    return { output: "{}", record: null, backend: "none" };
  }

  const dataDir =
    options.dataDir ??
    resolvePluginDataDir(process.argv, process.env, os.homedir());

  const backend = await persistHookEvent(record, dataDir, {
    useSqlite: options.useSqlite,
    pid: options.pid,
  });

  return {
    output: "{}",
    record,
    backend,
  };
}

function extractEventNameFromArgv(argv: readonly string[]): string | undefined {
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) {
      continue;
    }
    if (arg === "--data-dir") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      continue;
    }
    return arg;
  }
  return undefined;
}

export async function runHookCli(
  argv: readonly string[] = process.argv,
  env: Readonly<Record<string, string | undefined>> = process.env,
  stdinStream: NodeJS.ReadableStream = process.stdin,
  options: HookHandlerOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  try {
    const dataDir =
      options.dataDir ?? resolvePluginDataDir(argv, env, os.homedir());
    const eventNameArg = extractEventNameFromArgv(argv);
    const { text, truncated } = await readStdinWithLimit(
      stdinStream,
      MAX_HOOK_STDIN_BYTES,
    );

    if (!truncated) {
      await handleHookStdin(text, eventNameArg, {
        ...options,
        dataDir,
      });
    } else {
      stderr.write("teamwork-office hook: stdin exceeded 1 MiB, dropped.\n");
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      stderr.write(`teamwork-office hook warning: ${msg}\n`);
    } catch {
      // ignore stderr write failure
    }
  }

  stdout.write("{}\n");
  return 0;
}

function isExecutedAsHookMain(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  const base = path.basename(entryArg).toLowerCase();
  return (
    base === "hook.mjs" ||
    base === "hook.js" ||
    base === "hook-handler.ts" ||
    base === "hook-handler.js" ||
    base === "hook-handler.mjs"
  );
}

if (isExecutedAsHookMain()) {
  runHookCli().then((code) => {
    process.exitCode = code;
  });
}
