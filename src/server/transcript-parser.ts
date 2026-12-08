import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type {
  AgentLogEntry,
  TokenUsage,
  ToolTraceItem,
  TranscriptStepType,
} from "../shared/types.ts";

export const MAX_FIELD_CHARS = 8192;
export const HEAD_STEPS_KEEP = 5;
export const TAIL_RING_CAPACITY = 200;

export interface RawTranscriptToolCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

export interface RawTranscriptStep {
  step_index: number;
  source?: string;
  type: TranscriptStepType | string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  thinking?: string;
  content?: string;
  error?: string;
  tool_calls?: RawTranscriptToolCall[];
  truncated_fields?: string[];
  __origin: "primary" | "full";
}

export interface ParsedSubagentRef {
  conversationId: string;
  role?: string;
  typeName?: string;
  stepIndex: number;
  source: "invoke_subagent" | "send_message";
}

export interface ParsedTranscript {
  parentIdFromSystem: string | null;
  rootIdFromSystem: string | null;
  model: string | null;
  tokens: TokenUsage;
  lastActiveAt: number;
  logs: AgentLogEntry[];
  toolTraces: ToolTraceItem[];
  hasRunningTool: boolean;
  latestStepType: TranscriptStepType | null;
  latestPlannerHasToolCalls: boolean;
  waitingForSubagent: boolean;
  waitingSince: number | null;
  latestInText: string;
  latestToolText: string;
  latestOutText: string;
  subagentRefs: ParsedSubagentRef[];
  recipientIds: string[];
  totalStepsSeen: number;
  keptStepsCount: number;
  malformedLines: number;
  sourcesUsed: string[];
}

export interface HeadToolResolution {
  plannerStepIndex: number;
  callIndex: number;
  status: "DONE" | "ERROR";
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  error: string | null;
}

export interface StreamReadResult {
  steps: RawTranscriptStep[];
  totalStepsSeen: number;
  malformedLines: number;
  headToolResolutions: Map<string, HeadToolResolution>;
  extraSubagentRefs: ParsedSubagentRef[];
  extraRecipientIds: string[];
}

export interface ParseTranscriptOptions {
  transcriptPath?: string;
  transcriptFullPath?: string;
}

interface PendingToolEntry {
  trace: ToolTraceItem;
  plannerStepIndex: number;
  callIndex: number;
  unwrappedArgs: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function clipFieldText(text: string, maxChars = MAX_FIELD_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 16)}…[truncated]`;
}

/**
 * 安全解包 JSON 双层编码的参数值，例如 `"\"List files\""` -> `"List files"`，
 * `"[\"id1\"]"` -> `["id1"]`。普通字符串则原样返回。
 */
export function unwrapArgValue(value: unknown, depth = 0): unknown {
  if (depth >= 8) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return value;
    }
    const looksLikeJsonString =
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"));

    if (looksLikeJsonString) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "string") {
          return unwrapArgValue(parsed, depth + 1);
        }
        if (Array.isArray(parsed) || isPlainObject(parsed)) {
          return unwrapArgValue(parsed, depth + 1);
        }
      } catch {
        // 保留原始字符串
      }
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => unwrapArgValue(item, depth + 1));
  }

  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = unwrapArgValue(v, depth + 1);
    }
    return out;
  }

  return value;
}

function sanitizeToolCalls(rawCalls: unknown): RawTranscriptToolCall[] | undefined {
  if (!Array.isArray(rawCalls)) {
    return undefined;
  }
  const result: RawTranscriptToolCall[] = [];
  for (const item of rawCalls) {
    if (!isPlainObject(item) || typeof item.name !== "string") {
      continue;
    }
    const sanitizedArgs: Record<string, unknown> = {};
    if (isPlainObject(item.args)) {
      for (const [key, val] of Object.entries(item.args)) {
        if (typeof val === "string") {
          sanitizedArgs[key] = clipFieldText(val, MAX_FIELD_CHARS);
        } else {
          sanitizedArgs[key] = val;
        }
      }
    }
    const call: RawTranscriptToolCall = {
      name: item.name,
      args: sanitizedArgs,
    };
    if (typeof item.id === "string") {
      call.id = item.id;
    }
    result.push(call);
  }
  return result;
}

function normalizeRawStep(
  raw: Record<string, unknown>,
  fallbackIndex: number,
  origin: "primary" | "full",
): RawTranscriptStep | null {
  const typeVal = raw.type;
  if (typeof typeVal !== "string" || typeVal.trim().length === 0) {
    return null;
  }
  const stepIndex =
    typeof raw.step_index === "number" && Number.isFinite(raw.step_index)
      ? Math.trunc(raw.step_index)
      : fallbackIndex;

  const step: RawTranscriptStep = {
    step_index: stepIndex,
    type: typeVal.trim(),
    __origin: origin,
  };

  if (typeof raw.source === "string") {
    step.source = raw.source;
  }
  if (typeof raw.status === "string") {
    step.status = raw.status;
  }
  if (typeof raw.created_at === "string") {
    step.created_at = raw.created_at;
  }
  if (typeof raw.model === "string") {
    step.model = raw.model;
  }
  if (typeof raw.input_tokens === "number" && Number.isFinite(raw.input_tokens)) {
    step.input_tokens = raw.input_tokens;
  }
  if (typeof raw.output_tokens === "number" && Number.isFinite(raw.output_tokens)) {
    step.output_tokens = raw.output_tokens;
  }
  if (
    typeof raw.cache_read_tokens === "number" &&
    Number.isFinite(raw.cache_read_tokens)
  ) {
    step.cache_read_tokens = raw.cache_read_tokens;
  }
  if (typeof raw.thinking === "string") {
    step.thinking = clipFieldText(raw.thinking, MAX_FIELD_CHARS);
  }
  if (typeof raw.content === "string") {
    step.content = clipFieldText(raw.content, MAX_FIELD_CHARS);
  }
  if (typeof raw.error === "string") {
    step.error = clipFieldText(raw.error, MAX_FIELD_CHARS);
  }
  const calls = sanitizeToolCalls(raw.tool_calls);
  if (calls) {
    step.tool_calls = calls;
  }
  if (Array.isArray(raw.truncated_fields)) {
    step.truncated_fields = raw.truncated_fields.filter(
      (f): f is string => typeof f === "string",
    );
  }

  return step;
}

interface StreamPendingTool {
  stepIndex: number;
  callIndex: number;
  name: string;
  role?: string;
  typeName?: string;
  startedAt: number;
  isHeadStep: boolean;
}

/**
 * 流式读取单个 transcript*.jsonl 文件：
 * - 始终保留前 5 步（不丢 step_index: 0 的 USER_INPUT 与 SYSTEM_MESSAGE）
 * - 容量 200 的环形缓冲区保留最近 200 步
 * - 安全跳过畸形行、尾部截断行、非对象 JSON 行并计数 malformedLines
 * - 轻量化全文件追踪：跨窗保留头部工具的真实闭合状态与全量 subagentRefs
 */
export async function streamReadTranscriptFile(
  filePath: string,
  origin: "primary" | "full" = "primary",
): Promise<StreamReadResult> {
  if (!fs.existsSync(filePath)) {
    return {
      steps: [],
      totalStepsSeen: 0,
      malformedLines: 0,
      headToolResolutions: new Map(),
      extraSubagentRefs: [],
      extraRecipientIds: [],
    };
  }

  const headSteps: RawTranscriptStep[] = [];
  const ringBuffer: Array<RawTranscriptStep | undefined> = new Array(
    TAIL_RING_CAPACITY,
  );
  let ringWritePos = 0;
  let ringFilled = 0;
  let totalStepsSeen = 0;
  let malformedLines = 0;

  const streamPendingQueue: StreamPendingTool[] = [];
  const headToolResolutions = new Map<string, HeadToolResolution>();
  const extraSubagentRefs: ParsedSubagentRef[] = [];
  const extraRecipientSet = new Set<string>();
  let lastStreamTs = 0;

  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (line.length === 0) {
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        malformedLines += 1;
        continue;
      }

      if (!isPlainObject(parsed)) {
        malformedLines += 1;
        continue;
      }

      const step = normalizeRawStep(parsed, totalStepsSeen, origin);
      if (!step) {
        malformedLines += 1;
        continue;
      }

      const isHeadStep = headSteps.length < HEAD_STEPS_KEEP;
      if (isHeadStep) {
        headSteps.push(step);
      }
      ringBuffer[ringWritePos] = step;
      ringWritePos = (ringWritePos + 1) % TAIL_RING_CAPACITY;
      if (ringFilled < TAIL_RING_CAPACITY) {
        ringFilled += 1;
      }
      totalStepsSeen += 1;

      // 轻量化全文件追踪：避免头部前 5 步发起的工具/subagent 在跨窗后丢失或卡死
      const stepTs = parseTimestampMs(step.created_at, lastStreamTs);
      if (stepTs > lastStreamTs) {
        lastStreamTs = stepTs;
      }
      if (step.type === "PLANNER_RESPONSE" && step.tool_calls) {
        for (let idx = 0; idx < step.tool_calls.length; idx += 1) {
          const call = step.tool_calls[idx];
          if (!call) {
            continue;
          }
          const unwrappedRaw = unwrapArgValue(call.args ?? {});
          const unwrappedArgs = isPlainObject(unwrappedRaw) ? unwrappedRaw : {};
          const role =
            typeof unwrappedArgs.Role === "string" ? unwrappedArgs.Role : undefined;
          const typeName =
            typeof unwrappedArgs.TypeName === "string"
              ? unwrappedArgs.TypeName
              : undefined;
          streamPendingQueue.push({
            stepIndex: step.step_index,
            callIndex: idx,
            name: call.name,
            role,
            typeName,
            startedAt: stepTs,
            isHeadStep,
          });
          if (call.name === "send_message") {
            const recipient = unwrappedArgs.Recipient;
            if (
              typeof recipient === "string" &&
              isLikelyConversationId(recipient.trim())
            ) {
              const cleanRec = recipient.trim();
              extraRecipientSet.add(cleanRec);
              extraSubagentRefs.push({
                conversationId: cleanRec,
                stepIndex: step.step_index,
                source: "send_message",
              });
            }
          }
        }
      } else if (step.type === "GENERIC") {
        const content = step.content ?? "";
        const { createdAtMs, completedAtMs } = parseGenericTimestamps(
          content,
          stepTs,
        );
        const pending = streamPendingQueue.shift();
        const explicitDoneOrError =
          step.status === "DONE" || step.status === "ERROR";
        const isStillRunning =
          step.status === "RUNNING" ||
          (!explicitDoneOrError && completedAtMs === null);

        if (pending) {
          if (!isStillRunning && pending.isHeadStep) {
            const finalFinishedAt = completedAtMs ?? stepTs;
            const err = detectGenericToolError(step, content);
            headToolResolutions.set(
              `${pending.stepIndex}:${pending.callIndex}`,
              {
                plannerStepIndex: pending.stepIndex,
                callIndex: pending.callIndex,
                status: err ? "ERROR" : "DONE",
                startedAt: createdAtMs,
                finishedAt: finalFinishedAt,
                durationMs: Math.max(0, finalFinishedAt - createdAtMs),
                error: err,
              },
            );
          }
          if (pending.name === "invoke_subagent") {
            const createdId = extractSubagentCreatedId(content);
            if (createdId) {
              extraSubagentRefs.push({
                conversationId: createdId,
                role: pending.role,
                typeName: pending.typeName,
                stepIndex: step.step_index,
                source: "invoke_subagent",
              });
            }
          }
        } else {
          const createdId = extractSubagentCreatedId(content);
          if (createdId) {
            extraSubagentRefs.push({
              conversationId: createdId,
              stepIndex: step.step_index,
              source: "invoke_subagent",
            });
          }
        }
      }
    }
  } catch {
    // 若读取流中途异常（例如文件在旋转/截断），返回已安全读取的步
  } finally {
    rl.close();
    stream.destroy();
  }

  const tailSteps: RawTranscriptStep[] = [];
  const start =
    ringFilled < TAIL_RING_CAPACITY
      ? 0
      : ringWritePos;
  for (let i = 0; i < ringFilled; i += 1) {
    const idx = (start + i) % TAIL_RING_CAPACITY;
    const item = ringBuffer[idx];
    if (item) {
      tailSteps.push(item);
    }
  }

  const dedupMap = new Map<number, RawTranscriptStep>();
  for (const s of headSteps) {
    dedupMap.set(s.step_index, s);
  }
  for (const s of tailSteps) {
    dedupMap.set(s.step_index, s);
  }

  const steps = [...dedupMap.values()].sort(
    (a, b) => a.step_index - b.step_index,
  );

  return {
    steps,
    totalStepsSeen,
    malformedLines,
    headToolResolutions,
    extraSubagentRefs,
    extraRecipientIds: [...extraRecipientSet],
  };
}

function pickPreferredStep(
  existing: RawTranscriptStep | undefined,
  candidate: RawTranscriptStep,
): RawTranscriptStep {
  if (!existing) {
    return candidate;
  }
  const existingTruncated =
    Array.isArray(existing.truncated_fields) &&
    existing.truncated_fields.length > 0;
  const candidateTruncated =
    Array.isArray(candidate.truncated_fields) &&
    candidate.truncated_fields.length > 0;

  if (existingTruncated && !candidateTruncated) {
    return candidate;
  }
  if (!existingTruncated && candidateTruncated) {
    return existing;
  }
  if (candidate.__origin === "full" && existing.__origin !== "full") {
    return candidate;
  }
  return existing;
}

function retainHeadAndTail(steps: RawTranscriptStep[]): RawTranscriptStep[] {
  const sorted = [...steps].sort((a, b) => a.step_index - b.step_index);
  if (sorted.length <= HEAD_STEPS_KEEP + TAIL_RING_CAPACITY) {
    return sorted;
  }
  const head = sorted.slice(0, HEAD_STEPS_KEEP);
  const tail = sorted.slice(-TAIL_RING_CAPACITY);
  const merged = new Map<number, RawTranscriptStep>();
  for (const s of head) {
    merged.set(s.step_index, s);
  }
  for (const s of tail) {
    merged.set(s.step_index, s);
  }
  return [...merged.values()].sort((a, b) => a.step_index - b.step_index);
}

function parseTimestampMs(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : fallback;
}

function compactText(text: string, maxLen = 120): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, maxLen - 1)}…`;
}

function extractUserInputText(content: string): string {
  const match = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (match && match[1] !== undefined) {
    return match[1].trim();
  }
  return content.trim();
}

function extractSystemMessageInfo(content: string): {
  sender: string | null;
  rootConversationId: string | null;
  messageContent: string;
} {
  const blockMatch = content.match(
    /<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/i,
  );
  const inner = blockMatch && blockMatch[1] !== undefined ? blockMatch[1] : content;

  const senderMatch = inner.match(/\bsender=([^\s\r\n]+)/);
  const rootMatch = inner.match(/\brootConversationId[=:]\s*"?([a-zA-Z0-9_-]+)"?/);
  const contentMatch = inner.match(/\bcontent=([\s\S]*)$/);

  const sender =
    senderMatch && senderMatch[1] ? senderMatch[1].trim() : null;
  const rootConversationId =
    rootMatch && rootMatch[1] ? rootMatch[1].trim() : null;
  const messageContent =
    contentMatch && contentMatch[1] !== undefined
      ? contentMatch[1].trim()
      : inner.trim();

  return {
    sender,
    rootConversationId,
    messageContent,
  };
}

function formatToolArgsSummary(
  toolName: string,
  unwrappedArgs: Record<string, unknown>,
): string {
  const priorityKeys = [
    "Role",
    "TypeName",
    "Recipient",
    "CommandLine",
    "Path",
    "TargetFile",
    "AbsolutePath",
    "DirectoryPath",
    "Query",
    "SearchPath",
    "Message",
    "Prompt",
  ];

  const parts: string[] = [];
  for (const key of priorityKeys) {
    const val = unwrappedArgs[key];
    if (typeof val === "string" && val.trim().length > 0) {
      parts.push(val.trim());
      if (parts.length >= 2) {
        break;
      }
    } else if (Array.isArray(val) && val.length > 0) {
      parts.push(val.slice(0, 3).map(String).join(","));
      if (parts.length >= 2) {
        break;
      }
    }
  }

  if (parts.length > 0) {
    return compactText(parts.join(" · "), 120);
  }

  const keys = Object.keys(unwrappedArgs);
  if (keys.length === 0) {
    return "";
  }
  try {
    return compactText(JSON.stringify(unwrappedArgs), 120);
  } catch {
    return toolName;
  }
}

function parseGenericTimestamps(
  content: string,
  fallbackCreatedMs: number,
): {
  createdAtMs: number;
  completedAtMs: number | null;
} {
  const createdMatches = [...content.matchAll(/^Created At:\s*(.+)$/gm)];
  const completedMatches = [...content.matchAll(/^Completed At:\s*(.+)$/gm)];

  let createdAtMs = fallbackCreatedMs;
  if (createdMatches.length > 0) {
    const firstRaw = createdMatches[0]?.[1];
    createdAtMs = parseTimestampMs(firstRaw, fallbackCreatedMs);
  }

  let completedAtMs: number | null = null;
  if (completedMatches.length > 0) {
    const lastRaw = completedMatches[completedMatches.length - 1]?.[1];
    const parsed = parseTimestampMs(lastRaw, Number.NaN);
    if (Number.isFinite(parsed)) {
      completedAtMs = parsed;
    }
  }

  return { createdAtMs, completedAtMs };
}

function detectGenericToolError(
  step: RawTranscriptStep,
  content: string,
): string | null {
  if (step.error && step.error.trim().length > 0) {
    return compactText(step.error, 200);
  }
  if (step.status === "ERROR") {
    return compactText(content || "Tool execution failed", 200);
  }
  const exitMatch = content.match(
    /(?:Command exited with code|exit status)\s+([1-9]\d*)/i,
  );
  if (exitMatch) {
    return compactText(exitMatch[0], 200);
  }
  const encounteredMatch = content.match(
    /^Encountered error(?:\s+in tool execution)?:\s*(.+)$/im,
  );
  if (encounteredMatch) {
    return compactText(encounteredMatch[0], 200);
  }
  return null;
}

function extractSubagentCreatedId(content: string): string | null {
  if (!/Created the following subagent:/i.test(content)) {
    return null;
  }
  const match = content.match(/"conversationId"\s*:\s*"([^"]+)"/);
  return match && match[1] ? match[1].trim() : null;
}

function isLikelyConversationId(value: string | null): value is string {
  if (!value) {
    return false;
  }
  const lower = value.toLowerCase();
  if (lower === "system" || lower === "user" || lower === "model" || lower === "unknown") {
    return false;
  }
  return /^[a-zA-Z0-9_-]{6,120}$/.test(value);
}

/**
 * 解析并融合 transcript.jsonl 与 transcript_full.jsonl（支持仅提供其一）。
 */
export async function parseTranscriptSources(
  options: ParseTranscriptOptions,
): Promise<ParsedTranscript> {
  const sourcesUsed: string[] = [];
  const mergedSteps = new Map<number, RawTranscriptStep>();
  const mergedHeadResolutions = new Map<string, HeadToolResolution>();
  const streamSubagentRefs: ParsedSubagentRef[] = [];
  const streamRecipientIds = new Set<string>();
  let totalStepsSeen = 0;
  let malformedLines = 0;

  if (options.transcriptPath && fs.existsSync(options.transcriptPath)) {
    sourcesUsed.push(options.transcriptPath);
    const primary = await streamReadTranscriptFile(
      options.transcriptPath,
      "primary",
    );
    totalStepsSeen = Math.max(totalStepsSeen, primary.totalStepsSeen);
    malformedLines += primary.malformedLines;
    for (const step of primary.steps) {
      mergedSteps.set(
        step.step_index,
        pickPreferredStep(mergedSteps.get(step.step_index), step),
      );
    }
    for (const [k, res] of primary.headToolResolutions.entries()) {
      mergedHeadResolutions.set(k, res);
    }
    streamSubagentRefs.push(...primary.extraSubagentRefs);
    for (const rid of primary.extraRecipientIds) {
      streamRecipientIds.add(rid);
    }
  }

  if (options.transcriptFullPath && fs.existsSync(options.transcriptFullPath)) {
    sourcesUsed.push(options.transcriptFullPath);
    const full = await streamReadTranscriptFile(
      options.transcriptFullPath,
      "full",
    );
    totalStepsSeen = Math.max(totalStepsSeen, full.totalStepsSeen);
    malformedLines += full.malformedLines;
    for (const step of full.steps) {
      mergedSteps.set(
        step.step_index,
        pickPreferredStep(mergedSteps.get(step.step_index), step),
      );
    }
    for (const [k, res] of full.headToolResolutions.entries()) {
      mergedHeadResolutions.set(k, res);
    }
    streamSubagentRefs.push(...full.extraSubagentRefs);
    for (const rid of full.extraRecipientIds) {
      streamRecipientIds.add(rid);
    }
  }

  const orderedSteps = retainHeadAndTail([...mergedSteps.values()]);

  let parentIdFromSystem: string | null = null;
  let rootIdFromSystem: string | null = null;
  let model: string | null = null;
  const tokens: TokenUsage = { input: 0, output: 0, cacheRead: 0 };
  let lastActiveAt = 0;
  const logs: AgentLogEntry[] = [];
  const toolTraces: ToolTraceItem[] = [];
  const pendingToolQueue: PendingToolEntry[] = [];
  const subagentRefs: ParsedSubagentRef[] = [];
  const recipientIdSet = new Set<string>(streamRecipientIds);

  let latestStepType: TranscriptStepType | null = null;
  let latestPlannerHasToolCalls = false;
  let latestInText = "";
  let latestToolText = "";
  let latestOutText = "";
  let lastDispatchedSubagentAt: number | null = null;
  let hadActivityAfterDispatch = false;
  let prevStepIndex: number | null = null;

  for (const step of orderedSteps) {
    // 步号跳跃断层保护：清空断层前未闭合队列并收敛未闭合工具，避免跨窗错位与永久 RUNNING
    if (prevStepIndex !== null && step.step_index > prevStepIndex + 1) {
      while (pendingToolQueue.length > 0) {
        const orphan = pendingToolQueue.shift();
        if (!orphan) {
          continue;
        }
        const res = mergedHeadResolutions.get(
          `${orphan.plannerStepIndex}:${orphan.callIndex}`,
        );
        if (res) {
          orphan.trace.status = res.status;
          orphan.trace.startedAt = res.startedAt;
          orphan.trace.finishedAt = res.finishedAt;
          orphan.trace.durationMs = res.durationMs;
          orphan.trace.error = res.error;
        } else {
          const fallbackEnd =
            lastActiveAt > orphan.trace.startedAt
              ? lastActiveAt
              : orphan.trace.startedAt;
          orphan.trace.status = "DONE";
          orphan.trace.finishedAt = fallbackEnd;
          orphan.trace.durationMs = Math.max(
            0,
            fallbackEnd - orphan.trace.startedAt,
          );
        }
      }
      lastDispatchedSubagentAt = null;
      hadActivityAfterDispatch = true;
    }
    prevStepIndex = step.step_index;
    const stepTs = parseTimestampMs(step.created_at, lastActiveAt);
    if (stepTs > lastActiveAt) {
      lastActiveAt = stepTs;
    }

    const type = step.type;
    if (
      type === "USER_INPUT" ||
      type === "SYSTEM_MESSAGE" ||
      type === "PLANNER_RESPONSE" ||
      type === "GENERIC" ||
      type === "ERROR_MESSAGE"
    ) {
      latestStepType = type;
    }

    if (type === "USER_INPUT") {
      const text = extractUserInputText(step.content ?? "");
      if (text.length > 0) {
        latestInText = compactText(text, 80);
        logs.push({
          stepIndex: step.step_index,
          timestamp: stepTs,
          direction: "IN",
          summary: compactText(text, 100),
          detail: clipFieldText(text, 4000),
        });
      }
      hadActivityAfterDispatch = true;
    } else if (type === "SYSTEM_MESSAGE") {
      const info = extractSystemMessageInfo(step.content ?? "");
      if (!parentIdFromSystem && isLikelyConversationId(info.sender)) {
        parentIdFromSystem = info.sender;
      }
      if (!rootIdFromSystem && isLikelyConversationId(info.rootConversationId)) {
        rootIdFromSystem = info.rootConversationId;
      }
      if (info.messageContent.length > 0) {
        const isIdleNotice = /^Subagent\s+[a-zA-Z0-9_-]+\s+has gone idle\./i.test(
          info.messageContent,
        );
        if (!latestInText || !isIdleNotice) {
          latestInText = compactText(info.messageContent, 80);
        }
        logs.push({
          stepIndex: step.step_index,
          timestamp: stepTs,
          direction: "SYSTEM",
          summary: compactText(info.messageContent, 100),
          detail: clipFieldText(info.messageContent, 4000),
        });
      }
      hadActivityAfterDispatch = true;
    } else if (type === "PLANNER_RESPONSE") {
      if (step.model) {
        model = step.model;
      }
      tokens.input += step.input_tokens ?? 0;
      tokens.output += step.output_tokens ?? 0;
      tokens.cacheRead += step.cache_read_tokens ?? 0;

      const contentText = (step.content ?? "").trim();
      const thinkingText = (step.thinking ?? "").trim();
      const toolCalls = step.tool_calls ?? [];
      latestPlannerHasToolCalls = toolCalls.length > 0;

      if (contentText.length > 0) {
        latestOutText = compactText(contentText, 80);
        logs.push({
          stepIndex: step.step_index,
          timestamp: stepTs,
          direction: "OUT",
          summary: compactText(contentText, 100),
          detail: clipFieldText(contentText, 4000),
        });
      } else if (thinkingText.length > 0) {
        latestOutText = compactText(thinkingText, 80);
        logs.push({
          stepIndex: step.step_index,
          timestamp: stepTs,
          direction: "OUT",
          summary: compactText(`[思考] ${thinkingText}`, 100),
          detail: clipFieldText(thinkingText, 4000),
        });
      }

      if (toolCalls.length > 0) {
        hadActivityAfterDispatch = false;
        let allDispatchTools = true;
        for (let idx = 0; idx < toolCalls.length; idx += 1) {
          const call = toolCalls[idx];
          if (!call) {
            continue;
          }
          const unwrappedRaw = unwrapArgValue(call.args ?? {});
          const unwrappedArgs = isPlainObject(unwrappedRaw) ? unwrappedRaw : {};
          const argsSummary = formatToolArgsSummary(call.name, unwrappedArgs);

          const trace: ToolTraceItem = {
            id: call.id ?? `step-${step.step_index}-tool-${idx}`,
            name: call.name,
            argsSummary,
            status: "RUNNING",
            startedAt: stepTs,
            finishedAt: null,
            durationMs: null,
            error: null,
          };
          toolTraces.push(trace);
          pendingToolQueue.push({
            trace,
            plannerStepIndex: step.step_index,
            callIndex: idx,
            unwrappedArgs,
          });

          latestToolText = argsSummary
            ? compactText(`${call.name}: ${argsSummary}`, 60)
            : call.name;

          logs.push({
            stepIndex: step.step_index,
            timestamp: stepTs,
            direction: "TOOL",
            summary: argsSummary ? `${call.name} (${argsSummary})` : call.name,
            detail: clipFieldText(
              JSON.stringify({ tool: call.name, args: unwrappedArgs }),
              4000,
            ),
            toolName: call.name,
          });

          if (call.name === "send_message") {
            const recipient = unwrappedArgs.Recipient;
            if (typeof recipient === "string" && isLikelyConversationId(recipient.trim())) {
              const cleanRec = recipient.trim();
              recipientIdSet.add(cleanRec);
              subagentRefs.push({
                conversationId: cleanRec,
                stepIndex: step.step_index,
                source: "send_message",
              });
            }
          } else if (call.name !== "invoke_subagent") {
            allDispatchTools = false;
          }
        }
        if (allDispatchTools) {
          lastDispatchedSubagentAt = stepTs;
        } else {
          lastDispatchedSubagentAt = null;
        }
      } else {
        lastDispatchedSubagentAt = null;
        hadActivityAfterDispatch = true;
      }
    } else if (type === "GENERIC") {
      const content = step.content ?? "";
      const { createdAtMs, completedAtMs } = parseGenericTimestamps(
        content,
        stepTs,
      );
      if (completedAtMs !== null && completedAtMs > lastActiveAt) {
        lastActiveAt = completedAtMs;
      }

      const pending = pendingToolQueue.shift();
      if (pending) {
        const { trace, unwrappedArgs } = pending;
        trace.startedAt = createdAtMs;

        const explicitDoneOrError =
          step.status === "DONE" || step.status === "ERROR";
        const isStillRunning =
          step.status === "RUNNING" ||
          (!explicitDoneOrError && completedAtMs === null);
        if (isStillRunning) {
          trace.status = "RUNNING";
          trace.finishedAt = null;
          trace.durationMs = null;
        } else {
          const finalFinishedAt = completedAtMs ?? stepTs;
          const err = detectGenericToolError(step, content);
          trace.finishedAt = finalFinishedAt;
          trace.durationMs = Math.max(0, finalFinishedAt - createdAtMs);
          if (err) {
            trace.status = "ERROR";
            trace.error = err;
          } else {
            trace.status = "DONE";
            trace.error = null;
          }
        }

        if (trace.name === "invoke_subagent") {
          const createdId = extractSubagentCreatedId(content);
          if (createdId) {
            const role =
              typeof unwrappedArgs.Role === "string"
                ? unwrappedArgs.Role
                : undefined;
            const typeName =
              typeof unwrappedArgs.TypeName === "string"
                ? unwrappedArgs.TypeName
                : undefined;
            subagentRefs.push({
              conversationId: createdId,
              role,
              typeName,
              stepIndex: step.step_index,
              source: "invoke_subagent",
            });
          }
          if (completedAtMs !== null) {
            lastDispatchedSubagentAt = completedAtMs;
          }
        } else if (trace.name === "send_message" && completedAtMs !== null) {
          lastDispatchedSubagentAt = completedAtMs;
        }
      } else {
        // 即使队列已空（例如截断了头部工具调用），依然扫描子代理创建结果
        const createdId = extractSubagentCreatedId(content);
        if (createdId) {
          subagentRefs.push({
            conversationId: createdId,
            stepIndex: step.step_index,
            source: "invoke_subagent",
          });
        }
      }
    } else if (type === "ERROR_MESSAGE") {
      // 中间穿插的 ERROR_MESSAGE 不弹出 pendingToolQueue，自动跳过
      const errText = (step.error ?? step.content ?? "执行出错").trim();
      latestOutText = compactText(errText, 80);
      logs.push({
        stepIndex: step.step_index,
        timestamp: stepTs,
        direction: "ERROR",
        summary: compactText(errText, 100),
        detail: clipFieldText(errText, 4000),
      });
    }
  }

  // 合并全文件流式阶段捕获到的跨窗 subagentRefs，按 conversationId+stepIndex+source 去重
  const refDedup = new Map<string, ParsedSubagentRef>();
  for (const r of [...subagentRefs, ...streamSubagentRefs]) {
    const key = `${r.conversationId}::${r.stepIndex}::${r.source}`;
    const existing = refDedup.get(key);
    if (!existing) {
      refDedup.set(key, { ...r });
    } else {
      if (!existing.role && r.role) {
        existing.role = r.role;
      }
      if (!existing.typeName && r.typeName) {
        existing.typeName = r.typeName;
      }
    }
  }
  const mergedSubagentRefs = [...refDedup.values()].sort(
    (a, b) => a.stepIndex - b.stepIndex,
  );

  const hasRunningTool = toolTraces.some((t) => t.status === "RUNNING");
  const waitingForSubagent =
    !hasRunningTool &&
    !hadActivityAfterDispatch &&
    lastDispatchedSubagentAt !== null &&
    (mergedSubagentRefs.length > 0 || recipientIdSet.size > 0);

  return {
    parentIdFromSystem,
    rootIdFromSystem,
    model,
    tokens,
    lastActiveAt,
    logs,
    toolTraces,
    hasRunningTool,
    latestStepType,
    latestPlannerHasToolCalls,
    waitingForSubagent,
    waitingSince: waitingForSubagent ? lastDispatchedSubagentAt : null,
    latestInText,
    latestToolText,
    latestOutText,
    subagentRefs: mergedSubagentRefs,
    recipientIds: [...recipientIdSet],
    totalStepsSeen,
    keptStepsCount: orderedSteps.length,
    malformedLines,
    sourcesUsed,
  };
}

/**
 * 便捷函数：给定日志目录（例如 `<brain>/<id>/.system_generated/logs`）解析双源 transcript。
 */
export async function parseTranscriptDirectory(
  logsDir: string,
): Promise<ParsedTranscript> {
  return parseTranscriptSources({
    transcriptPath: path.join(logsDir, "transcript.jsonl"),
    transcriptFullPath: path.join(logsDir, "transcript_full.jsonl"),
  });
}
