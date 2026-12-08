import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readHookEvents } from "../hook/hook-handler.ts";
import { resolvePluginDataDir } from "../shared/data-dir.ts";
import { redactSnapshot } from "../shared/redactor.ts";
import { reconcileAgentStates } from "../shared/state-machine.ts";
import type {
  AgentLogEntry,
  HookEventRecord,
  OfficeSnapshot,
  PreviousAgentState,
  RawAgentInput,
  SessionTreeSummary,
  StateMachineThresholds,
  ToolTraceItem,
} from "../shared/types.ts";
import {
  clipFieldText,
  parseTranscriptSources,
  type ParsedTranscript,
} from "./transcript-parser.ts";

export const MAX_CONVERSATION_TREE_DEPTH = 4;
export const MAX_LOGS_PER_AGENT = 80;
export const MAX_LOG_DETAIL_CHARS = 4000;
export const MAX_TRACES_PER_AGENT = 50;

export interface RemoteConversation {
  id: string;
  metadata?: {
    createTime?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
    archived?: boolean;
  };
  state?: {
    summary?: string;
    runState?: string;
    updateTime?: string;
  };
}

export interface ListConversationsRequest {
  pageSize?: number;
  pageToken?: string;
  parentConversationId?: string;
  includeArchived?: boolean;
}

export interface ListConversationsResponse {
  conversations?: RemoteConversation[];
  nextPageToken?: string;
}

export interface ConversationServiceClient {
  listConversations(
    params: ListConversationsRequest,
  ): Promise<ListConversationsResponse>;
  getConversation?(conversationId: string): Promise<RemoteConversation | null>;
}

export interface SessionDiscoveryOptions {
  roots?: readonly string[];
  dataDir?: string;
  homeDir?: string;
  sqliteSummaryPath?: string | null;
  conversationServiceClient?: ConversationServiceClient | null;
  env?: Readonly<Record<string, string | undefined>>;
  nowMs?: number;
  idleThresholdMs?: number;
  thresholdsOverride?: Partial<StateMachineThresholds>;
  previousStates?: Map<string, PreviousAgentState> | null;
  selectedRootId?: string;
  redact?: boolean;
  useSqliteHooks?: boolean;
}

export interface DiscoverSnapshotResult {
  snapshot: OfficeSnapshot;
  nextStates: Map<string, PreviousAgentState>;
}

interface SubagentFileMeta {
  conversationId: string;
  parentId: string;
  role?: string;
  typeName?: string;
  state?: string;
  spawnStepIndex?: number;
  workspacePath?: string;
}

interface SqliteSummaryMeta {
  id: string;
  title?: string;
  parentId?: string;
  rootId?: string;
  runState?: string;
  lastModifiedMs?: number;
}

interface MutableAgentNode {
  id: string;
  parentBySubagentJson: string | null;
  parentByTranscriptInvoke: string | null;
  parentByTranscriptSendMessage: string | null;
  parentBySystemMessage: string | null;
  rootByMessagesMeta: string | null;
  parentBySqliteOrService: string | null;
  rootBySqliteOrService: string | null;
  role: string | null;
  typeName: string | null;
  titleHint: string | null;
  workspacePath: string | null;
  subagentState: string | null;
  conversationRunState: string | null;
  parsedTranscript: ParsedTranscript | null;
  hooks: HookEventRecord[];
  remoteUpdateMs: number;
  sqliteModifiedMs: number;
  fromService: boolean;
  hasLocalBrainDir: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeFileUriToPath(uri: string): string {
  if (!uri.startsWith("file:///")) {
    return uri;
  }
  try {
    let inner = decodeURIComponent(uri.slice("file:///".length));
    if (/^[a-zA-Z]:/.test(inner)) {
      return inner.replace(/\//g, "\\");
    }
    return `/${inner}`;
  } catch {
    return uri;
  }
}

function parseIsoMs(raw: string | undefined): number {
  if (!raw) {
    return 0;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function isValidConversationId(id: string | null | undefined): id is string {
  if (!id) {
    return false;
  }
  const trimmed = id.trim();
  if (trimmed.length === 0 || trimmed.includes("/") || trimmed.includes("\\")) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  return lower !== "system" && lower !== "user" && lower !== "model" && lower !== "unknown";
}

function getOrCreateNode(
  nodes: Map<string, MutableAgentNode>,
  id: string,
): MutableAgentNode {
  let node = nodes.get(id);
  if (!node) {
    node = {
      id,
      parentBySubagentJson: null,
      parentByTranscriptInvoke: null,
      parentByTranscriptSendMessage: null,
      parentBySystemMessage: null,
      rootByMessagesMeta: null,
      parentBySqliteOrService: null,
      rootBySqliteOrService: null,
      role: null,
      typeName: null,
      titleHint: null,
      workspacePath: null,
      subagentState: null,
      conversationRunState: null,
      parsedTranscript: null,
      hooks: [],
      remoteUpdateMs: 0,
      sqliteModifiedMs: 0,
      fromService: false,
      hasLocalBrainDir: false,
    };
    nodes.set(id, node);
  }
  return node;
}

/**
 * 构建只读 Antigravity ConversationService HTTP+JSON 客户端。
 */
export function createHttpConversationServiceClient(
  address: string,
  csrfToken: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): ConversationServiceClient {
  const cleanAddr = address.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const baseUrl = `http://${cleanAddr}/product.v1.ConversationService`;

  async function postRpc<T>(method: string, body: unknown): Promise<T | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const resp = await fetchImpl(`${baseUrl}/${method}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!resp.ok) {
        return null;
      }
      const data: unknown = await resp.json();
      return isPlainObject(data) ? (data as T) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async listConversations(params) {
      const data = await postRpc<ListConversationsResponse>(
        "ListConversations",
        params,
      );
      return data ?? { conversations: [] };
    },
    async getConversation(conversationId) {
      const data = await postRpc<{ conversation?: RemoteConversation }>(
        "GetConversation",
        { conversationId },
      );
      return data?.conversation ?? null;
    },
  };
}

export function getDefaultBrainRoots(homeDir: string): string[] {
  return [
    path.join(homeDir, ".gemini", "antigravity", "brain"),
    path.join(homeDir, ".gemini", "antigravity-ide", "brain"),
    path.join(homeDir, ".gemini", "antigravity-cli", "brain"),
  ];
}

async function scanSubagentJsonFiles(
  parentId: string,
  subagentsDir: string,
): Promise<SubagentFileMeta[]> {
  if (!fs.existsSync(subagentsDir)) {
    return [];
  }
  const results: SubagentFileMeta[] = [];
  try {
    const entries = await fsp.readdir(subagentsDir);
    for (const fileName of entries) {
      if (!fileName.endsWith(".json")) {
        continue;
      }
      try {
        const raw = await fsp.readFile(path.join(subagentsDir, fileName), "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (!isPlainObject(parsed)) {
          continue;
        }
        const cid =
          typeof parsed.conversationId === "string"
            ? parsed.conversationId.trim()
            : path.basename(fileName, ".json");
        if (!isValidConversationId(cid)) {
          continue;
        }
        const desc = isPlainObject(parsed.subagentDescriptor)
          ? parsed.subagentDescriptor
          : {};
        const workspaceUris = Array.isArray(parsed.workspaceUris)
          ? parsed.workspaceUris
          : [];
        const firstUri =
          typeof workspaceUris[0] === "string" ? workspaceUris[0] : undefined;

        results.push({
          conversationId: cid,
          parentId,
          role: typeof desc.role === "string" ? desc.role : undefined,
          typeName: typeof desc.typeName === "string" ? desc.typeName : undefined,
          state: typeof parsed.state === "string" ? parsed.state : undefined,
          spawnStepIndex:
            typeof parsed.spawnStepIndex === "number"
              ? parsed.spawnStepIndex
              : undefined,
          workspacePath: firstUri ? decodeFileUriToPath(firstUri) : undefined,
        });
      } catch {
        // 忽略单个损坏 subagent json
      }
    }
  } catch {
    // 忽略目录错误
  }
  return results;
}

async function scanMessagesMetadata(
  cid: string,
  messagesDir: string,
): Promise<{ rootConversationId: string | null; senderParentId: string | null }> {
  if (!fs.existsSync(messagesDir)) {
    return { rootConversationId: null, senderParentId: null };
  }
  let rootConversationId: string | null = null;
  let senderParentId: string | null = null;

  try {
    const entries = await fsp.readdir(messagesDir);
    for (const fileName of entries) {
      if (!fileName.endsWith(".json") || fileName === "read.json") {
        continue;
      }
      try {
        const raw = await fsp.readFile(path.join(messagesDir, fileName), "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (!isPlainObject(parsed)) {
          continue;
        }
        const meta = isPlainObject(parsed.sourceMetadata)
          ? parsed.sourceMetadata
          : null;
        if (meta && typeof meta.rootConversationId === "string") {
          const candidateRoot = meta.rootConversationId.trim();
          if (isValidConversationId(candidateRoot) && candidateRoot !== cid) {
            rootConversationId = candidateRoot;
          }
        }
        if (typeof parsed.sender === "string") {
          const sender = parsed.sender.trim();
          if (isValidConversationId(sender) && sender !== cid) {
            senderParentId = sender;
          }
        }
        if (rootConversationId && senderParentId) {
          break;
        }
      } catch {
        // 忽略单个损坏消息文件
      }
    }
  } catch {
    // ignore
  }

  return { rootConversationId, senderParentId };
}

async function readSqliteSummariesSafe(
  sqlitePath: string | null | undefined,
): Promise<SqliteSummaryMeta[]> {
  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    return [];
  }
  let db: InstanceType<typeof import("node:sqlite").DatabaseSync> | null = null;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(sqlitePath, { readOnly: true });
    db.exec("PRAGMA busy_timeout=500;");

    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')",
      )
      .all() as Array<{ name?: string }>;

    const tableNames = tables
      .map((t) => t.name)
      .filter((n): n is string => typeof n === "string");

    const preferredTable =
      tableNames.find((n) => n === "conversation_summaries") ??
      tableNames.find((n) => n === "conversations") ??
      tableNames.find((n) => n.includes("conversation"));

    if (!preferredTable) {
      return [];
    }

    const pragmaCols = db
      .prepare(`PRAGMA table_info("${preferredTable.replace(/"/g, "")}")`)
      .all() as Array<{ name?: string }>;
    const colSet = new Set(
      pragmaCols
        .map((c) => c.name)
        .filter((n): n is string => typeof n === "string"),
    );

    const idCol = colSet.has("conversation_id")
      ? "conversation_id"
      : colSet.has("id")
        ? "id"
        : null;
    if (!idCol) {
      return [];
    }

    const selectCols = [idCol];
    const optionalCols = [
      "title",
      "summary",
      "parent_conversation_id",
      "root_conversation_id",
      "status",
      "run_state",
      "last_modified_time",
      "updated_at",
    ];
    for (const c of optionalCols) {
      if (colSet.has(c)) {
        selectCols.push(c);
      }
    }

    const rows = db
      .prepare(
        `SELECT ${selectCols.join(", ")} FROM "${preferredTable.replace(/"/g, "")}" LIMIT 200`,
      )
      .all() as Array<Record<string, unknown>>;

    const out: SqliteSummaryMeta[] = [];
    for (const row of rows) {
      const id = row[idCol];
      if (typeof id !== "string" || !isValidConversationId(id)) {
        continue;
      }
      const title =
        typeof row.title === "string" && row.title.trim().length > 0
          ? row.title.trim()
          : typeof row.summary === "string" && row.summary.trim().length > 0
            ? row.summary.trim()
            : undefined;
      const parentId =
        typeof row.parent_conversation_id === "string" &&
        isValidConversationId(row.parent_conversation_id)
          ? row.parent_conversation_id.trim()
          : undefined;
      const rootId =
        typeof row.root_conversation_id === "string" &&
        isValidConversationId(row.root_conversation_id)
          ? row.root_conversation_id.trim()
          : undefined;
      const runState =
        typeof row.run_state === "string"
          ? row.run_state
          : typeof row.status === "string"
            ? row.status
            : undefined;

      let lastModifiedMs: number | undefined;
      const rawTime = row.last_modified_time ?? row.updated_at;
      if (typeof rawTime === "number" && Number.isFinite(rawTime)) {
        lastModifiedMs = rawTime > 1e12 ? rawTime : rawTime * 1000;
      } else if (typeof rawTime === "string") {
        const parsed = Date.parse(rawTime);
        if (Number.isFinite(parsed)) {
          lastModifiedMs = parsed;
        }
      }

      out.push({
        id,
        title,
        parentId,
        rootId,
        runState,
        lastModifiedMs,
      });
    }

    // 尝试读取可选的 conversation_parents 映射表
    if (tableNames.includes("conversation_parents")) {
      const pCols = db
        .prepare('PRAGMA table_info("conversation_parents")')
        .all() as Array<{ name?: string }>;
      const pColSet = new Set(
        pCols.map((c) => c.name).filter((n): n is string => typeof n === "string"),
      );
      const childCol = pColSet.has("conversation_id")
        ? "conversation_id"
        : pColSet.has("child_conversation_id")
          ? "child_conversation_id"
          : null;
      const parentCol = pColSet.has("parent_conversation_id")
        ? "parent_conversation_id"
        : pColSet.has("parent_id")
          ? "parent_id"
          : null;
      if (childCol && parentCol) {
        const pRows = db
          .prepare(`SELECT ${childCol}, ${parentCol} FROM "conversation_parents" LIMIT 500`)
          .all() as Array<Record<string, unknown>>;
        const byId = new Map(out.map((item) => [item.id, item]));
        for (const pr of pRows) {
          const cid = pr[childCol];
          const pid = pr[parentCol];
          if (
            typeof cid === "string" &&
            typeof pid === "string" &&
            isValidConversationId(cid) &&
            isValidConversationId(pid)
          ) {
            const existing = byId.get(cid);
            if (existing) {
              if (!existing.parentId) {
                existing.parentId = pid;
              }
            } else {
              const entry: SqliteSummaryMeta = { id: cid, parentId: pid };
              byId.set(cid, entry);
              out.push(entry);
            }
          }
        }
      }
    }

    return out;
  } catch {
    return [];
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

function mergeRemoteConversation(
  existing: RemoteConversation | undefined,
  incoming: RemoteConversation,
): RemoteConversation {
  if (!existing) {
    return incoming;
  }
  return {
    id: existing.id,
    metadata: {
      ...incoming.metadata,
      ...existing.metadata,
    },
    annotations: {
      ...incoming.annotations,
      ...existing.annotations,
    },
    state: {
      ...incoming.state,
      ...existing.state,
    },
  };
}

/**
 * 递归调用 ConversationService.listConversations({"parentConversationId": cid})，
 * maxDepth = 4，使用 visited 集合防止环路。
 */
async function discoverRemoteConversations(
  client: ConversationServiceClient,
  seedIds: readonly string[],
): Promise<RemoteConversation[]> {
  const collected = new Map<string, RemoteConversation>();
  const topLevelIds = new Set<string>();
  const queriedParents = new Set<string>();

  try {
    const topResp = await client.listConversations({
      pageSize: 50,
      includeArchived: false,
    });
    for (const conv of topResp.conversations ?? []) {
      if (isValidConversationId(conv.id)) {
        collected.set(conv.id, mergeRemoteConversation(collected.get(conv.id), conv));
        if (!conv.metadata?.parentConversationId) {
          topLevelIds.add(conv.id);
        }
      }
    }
  } catch {
    return [];
  }

  let currentFrontier = new Set<string>([
    ...seedIds.filter((id) => isValidConversationId(id)),
    ...collected.keys(),
  ]);

  for (let depth = 0; depth < MAX_CONVERSATION_TREE_DEPTH; depth += 1) {
    if (currentFrontier.size === 0) {
      break;
    }
    const nextFrontier = new Set<string>();
    for (const parentId of currentFrontier) {
      if (queriedParents.has(parentId)) {
        continue;
      }
      queriedParents.add(parentId);
      try {
        const childResp = await client.listConversations({
          parentConversationId: parentId,
          pageSize: 50,
          includeArchived: false,
        });
        for (const child of childResp.conversations ?? []) {
          if (!isValidConversationId(child.id)) {
            continue;
          }
          // 若该节点已是已确认的无父顶层根，拒绝环形回挂
          const sanitizedChild: RemoteConversation = topLevelIds.has(child.id)
            ? {
                ...child,
                metadata: {
                  ...child.metadata,
                  parentConversationId: undefined,
                },
              }
            : child;
          collected.set(
            child.id,
            mergeRemoteConversation(collected.get(child.id), sanitizedChild),
          );
          if (!queriedParents.has(child.id)) {
            nextFrontier.add(child.id);
          }
        }
      } catch {
        // 单个分支查询失败静默跳过
      }
    }
    currentFrontier = nextFrontier;
  }

  return [...collected.values()];
}

function resolveDirectParentId(node: MutableAgentNode): string | null {
  const candidates = [
    node.parentBySubagentJson,
    node.parentByTranscriptInvoke,
    node.parentBySystemMessage,
    node.parentByTranscriptSendMessage,
    node.parentBySqliteOrService,
    node.rootByMessagesMeta,
    node.rootBySqliteOrService,
  ];
  for (const cand of candidates) {
    if (cand && cand !== node.id) {
      return cand;
    }
  }
  return null;
}

function getNodeEarliestTs(node: MutableAgentNode): number {
  let minTs = Number.POSITIVE_INFINITY;
  const logs = node.parsedTranscript?.logs ?? [];
  if (logs.length > 0 && logs[0] && logs[0].timestamp > 0) {
    minTs = Math.min(minTs, logs[0].timestamp);
  }
  for (const h of node.hooks) {
    if (h.timestamp > 0) {
      minTs = Math.min(minTs, h.timestamp);
    }
  }
  if (node.parsedTranscript?.lastActiveAt && node.parsedTranscript.lastActiveAt > 0) {
    minTs = Math.min(minTs, node.parsedTranscript.lastActiveAt);
  }
  if (node.remoteUpdateMs > 0) {
    minTs = Math.min(minTs, node.remoteUpdateMs);
  }
  if (node.sqliteModifiedMs > 0) {
    minTs = Math.min(minTs, node.sqliteModifiedMs);
  }
  return Number.isFinite(minTs) ? minTs : Number.MAX_SAFE_INTEGER;
}

function hasUserInputStep(node: MutableAgentNode): boolean {
  return (node.parsedTranscript?.logs ?? []).some((l) => l.direction === "IN");
}

function compareRootCandidate(a: MutableAgentNode, b: MutableAgentNode): number {
  const aUser = hasUserInputStep(a);
  const bUser = hasUserInputStep(b);
  if (aUser !== bUser) {
    return aUser ? -1 : 1;
  }
  const aTs = getNodeEarliestTs(a);
  const bTs = getNodeEarliestTs(b);
  if (aTs !== bTs) {
    return aTs - bTs;
  }
  return a.id.localeCompare(b.id);
}

/**
 * 构建连通分量并执行确定性选根断环合并：
 * - 无环连通分量：取唯一无父节点为 rootId
 * - 存在 A->B->A 等环形引用时：在连通分量内按 USER_INPUT -> 最早时间戳 -> 字典序 确定性选出唯一 rootId 并断环
 */
function buildConnectedTrees(
  activeNodes: ReadonlyMap<string, MutableAgentNode>,
  parentMap: Map<string, string | null>,
): Map<string, MutableAgentNode[]> {
  const undirected = new Map<string, Set<string>>();
  for (const id of activeNodes.keys()) {
    undirected.set(id, new Set());
  }

  // 若多个节点父指向同一个缺失的外部 rootId，也归入同一连通分量
  const byExternalParent = new Map<string, string[]>();
  for (const [id] of activeNodes.entries()) {
    const p = parentMap.get(id) ?? null;
    if (!p || p === id) {
      continue;
    }
    if (activeNodes.has(p)) {
      undirected.get(id)?.add(p);
      undirected.get(p)?.add(id);
    } else {
      const list = byExternalParent.get(p);
      if (list) {
        list.push(id);
      } else {
        byExternalParent.set(p, [id]);
      }
    }
  }
  for (const group of byExternalParent.values()) {
    const head = group[0];
    if (!head) {
      continue;
    }
    for (let i = 1; i < group.length; i += 1) {
      const member = group[i];
      if (member) {
        undirected.get(head)?.add(member);
        undirected.get(member)?.add(head);
      }
    }
  }

  const visited = new Set<string>();
  const trees = new Map<string, MutableAgentNode[]>();

  for (const id of activeNodes.keys()) {
    if (visited.has(id)) {
      continue;
    }
    const component: MutableAgentNode[] = [];
    const queue: string[] = [id];
    visited.add(id);

    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur) {
        continue;
      }
      const node = activeNodes.get(cur);
      if (node) {
        component.push(node);
      }
      for (const nxt of undirected.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }

    if (component.length === 0) {
      continue;
    }

    const naturalRoots = component.filter((m) => {
      const p = parentMap.get(m.id) ?? null;
      return p === null || !activeNodes.has(p);
    });

    let rootNode: MutableAgentNode;
    if (naturalRoots.length > 0) {
      naturalRoots.sort(compareRootCandidate);
      rootNode = naturalRoots[0]!;
    } else {
      // 纯环或全员都有活跃父节点（例如 A->B->A 或 C->A<->B）：确定性选出唯一根并断环
      const sorted = [...component].sort(compareRootCandidate);
      rootNode = sorted[0]!;
    }

    const rootId = rootNode.id;
    parentMap.set(rootId, null);

    // 确保分量内所有非根节点沿 parentMap 都能无环收敛至 rootId
    for (const member of component) {
      if (member.id === rootId) {
        continue;
      }
      const chainVisited = new Set<string>([member.id]);
      let curId: string = member.id;
      let reachesRoot = false;
      for (let step = 0; step < component.length + 2; step += 1) {
        const p = parentMap.get(curId) ?? null;
        if (!p || !activeNodes.has(p)) {
          // 断头或外部父节点：挂载到 rootId
          if (curId !== rootId) {
            parentMap.set(curId, rootId);
          }
          reachesRoot = true;
          break;
        }
        if (p === rootId) {
          reachesRoot = true;
          break;
        }
        if (chainVisited.has(p)) {
          // 遇到不含 rootId 的局部子环，断开 curId -> p 并改挂 rootId
          parentMap.set(curId, rootId);
          reachesRoot = true;
          break;
        }
        chainVisited.add(p);
        curId = p;
      }
      if (!reachesRoot) {
        parentMap.set(member.id, rootId);
      }
    }

    trees.set(rootId, component);
  }

  return trees;
}

function deriveWorkspaceName(rawPath: string | null): string {
  if (!rawPath || rawPath.trim().length === 0) {
    return "local-workspace";
  }
  const clean = rawPath.trim().replace(/[\\/]+$/, "");
  const base = path.basename(clean);
  return base.length > 0 ? rawPath : "local-workspace";
}

function deriveSessionTitle(
  rootNode: MutableAgentNode,
  members: readonly MutableAgentNode[],
): string {
  if (rootNode.titleHint && rootNode.titleHint.trim().length > 0) {
    return rootNode.titleHint.trim().slice(0, 80);
  }
  const logs = rootNode.parsedTranscript?.logs ?? [];
  const firstIn = logs.find((l) => l.direction === "IN");
  if (firstIn && firstIn.summary.trim().length > 0) {
    return firstIn.summary.trim().slice(0, 80);
  }
  const firstSys = logs.find((l) => l.direction === "SYSTEM");
  if (firstSys && firstSys.summary.trim().length > 0) {
    return firstSys.summary.trim().slice(0, 80);
  }
  for (const m of members) {
    const firstHookReason = m.hooks.find((h) => h.workspacePath)?.workspacePath;
    if (firstHookReason) {
      return `会话 ${path.basename(firstHookReason)} (${rootNode.id.slice(0, 8)})`;
    }
  }
  return `协同会话 ${rootNode.id.slice(0, 8)}`;
}

function trimLogs(logs: readonly AgentLogEntry[]): AgentLogEntry[] {
  const sliced = logs.slice(-MAX_LOGS_PER_AGENT);
  return sliced.map((entry) => ({
    ...entry,
    detail: clipFieldText(entry.detail, MAX_LOG_DETAIL_CHARS),
  }));
}

function trimTraces(traces: readonly ToolTraceItem[]): ToolTraceItem[] {
  return traces.slice(-MAX_TRACES_PER_AGENT).map((t) => ({ ...t }));
}

function toRawAgentInput(
  node: MutableAgentNode,
  parentId: string | null,
  rootId: string,
  isRoot: boolean,
  hasActiveChildren: boolean,
): RawAgentInput {
  const parsed = node.parsedTranscript;
  const sortedHooks = [...node.hooks].sort((a, b) => a.timestamp - b.timestamp);
  const latestHook =
    sortedHooks.length > 0
      ? sortedHooks[sortedHooks.length - 1] ?? null
      : null;

  const latestHookTs = latestHook?.timestamp ?? 0;
  const transcriptTs = parsed?.lastActiveAt ?? 0;
  const lastActiveAt = Math.max(
    transcriptTs,
    latestHookTs,
    node.remoteUpdateMs,
    node.sqliteModifiedMs,
  );

  const logs = parsed ? trimLogs(parsed.logs) : [];
  const toolTraces = parsed ? trimTraces(parsed.toolTraces) : [];

  let latestInText = parsed?.latestInText ?? "";
  if (!latestInText && latestHook?.workspacePath) {
    latestInText = `工作区: ${path.basename(latestHook.workspacePath)}`;
  }
  let latestToolText = parsed?.latestToolText ?? "";
  if (!latestToolText && latestHook?.toolName) {
    latestToolText = latestHook.toolArgsSummary
      ? `${latestHook.toolName}: ${latestHook.toolArgsSummary}`
      : latestHook.toolName;
  }

  return {
    id: node.id,
    parentId,
    rootId,
    role: node.role ?? (isRoot ? "主控 Agent" : "Teamwork 子代理"),
    typeName: node.typeName ?? (isRoot ? "orchestrator" : "subagent"),
    isRoot,
    model: parsed?.model ?? null,
    tokens: parsed ? { ...parsed.tokens } : { input: 0, output: 0, cacheRead: 0 },
    lastActiveAt,
    logs,
    toolTraces,
    latestHook,
    hooks: sortedHooks,
    subagentState: node.subagentState,
    conversationRunState: node.conversationRunState,
    hasRunningTool: parsed?.hasRunningTool ?? false,
    latestStepType: parsed?.latestStepType ?? null,
    latestPlannerHasToolCalls: parsed?.latestPlannerHasToolCalls ?? false,
    waitingForSubagent: Boolean(parsed?.waitingForSubagent && hasActiveChildren),
    waitingSince: parsed?.waitingSince ?? null,
    latestInText,
    latestToolText,
    latestOutText: parsed?.latestOutText ?? "",
  };
}

function isMeaningfulNode(node: MutableAgentNode): boolean {
  if ((node.parsedTranscript?.totalStepsSeen ?? 0) > 0) {
    return true;
  }
  if (node.hooks.length > 0) {
    return true;
  }
  if (node.parentBySubagentJson || node.parentByTranscriptInvoke) {
    return true;
  }
  if (node.fromService) {
    return true;
  }
  return false;
}

/**
 * 发现本地全部多智能体协同会话树并生成当前 OfficeSnapshot。
 */
export async function discoverOfficeSnapshot(
  options: SessionDiscoveryOptions = {},
): Promise<DiscoverSnapshotResult> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const nowMs = options.nowMs ?? Date.now();
  const dataDir =
    options.dataDir ?? resolvePluginDataDir(process.argv, env, homeDir);
  const roots = options.roots ?? getDefaultBrainRoots(homeDir);

  const nodes = new Map<string, MutableAgentNode>();

  // 1. 扫描所有 brain roots
  for (const rootDir of roots) {
    if (!fs.existsSync(rootDir)) {
      continue;
    }
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = await fsp.readdir(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of dirEntries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }
      const cid = entry.name;
      if (!isValidConversationId(cid)) {
        continue;
      }
      const convDir = path.join(rootDir, cid);
      const sysGenDir = path.join(convDir, ".system_generated");
      const logsDir = path.join(sysGenDir, "logs");

      const node = getOrCreateNode(nodes, cid);
      node.hasLocalBrainDir = true;

      const tPath = path.join(logsDir, "transcript.jsonl");
      const tfPath = path.join(logsDir, "transcript_full.jsonl");
      if (fs.existsSync(tPath) || fs.existsSync(tfPath)) {
        const parsed = await parseTranscriptSources({
          transcriptPath: fs.existsSync(tPath) ? tPath : undefined,
          transcriptFullPath: fs.existsSync(tfPath) ? tfPath : undefined,
        });
        node.parsedTranscript = parsed;

        if (parsed.parentIdFromSystem) {
          node.parentBySystemMessage = parsed.parentIdFromSystem;
        }
        if (parsed.rootIdFromSystem) {
          node.rootByMessagesMeta = parsed.rootIdFromSystem;
        }

        for (const ref of parsed.subagentRefs) {
          const child = getOrCreateNode(nodes, ref.conversationId);
          if (ref.source === "invoke_subagent") {
            if (!child.parentByTranscriptInvoke) {
              child.parentByTranscriptInvoke = cid;
            }
          } else if (ref.source === "send_message") {
            if (!child.parentByTranscriptSendMessage && ref.conversationId !== cid) {
              child.parentByTranscriptSendMessage = cid;
            }
          }
          if (ref.role && !child.role) {
            child.role = ref.role;
          }
          if (ref.typeName && !child.typeName) {
            child.typeName = ref.typeName;
          }
        }
      }

      // 第 1 级：subagents/*.json
      const subagents = await scanSubagentJsonFiles(
        cid,
        path.join(sysGenDir, "subagents"),
      );
      for (const sub of subagents) {
        const child = getOrCreateNode(nodes, sub.conversationId);
        child.parentBySubagentJson = sub.parentId;
        if (sub.role) {
          child.role = sub.role;
        }
        if (sub.typeName) {
          child.typeName = sub.typeName;
        }
        if (sub.state) {
          child.subagentState = sub.state;
        }
        if (sub.workspacePath && !child.workspacePath) {
          child.workspacePath = sub.workspacePath;
        }
        if (sub.workspacePath && !node.workspacePath) {
          node.workspacePath = sub.workspacePath;
        }
      }

      // 第 3 级：messages/*.json 的 rootConversationId / sender
      const msgMeta = await scanMessagesMetadata(
        cid,
        path.join(sysGenDir, "messages"),
      );
      if (msgMeta.rootConversationId && !node.rootByMessagesMeta) {
        node.rootByMessagesMeta = msgMeta.rootConversationId;
      }
      if (msgMeta.senderParentId && !node.parentBySystemMessage) {
        node.parentBySystemMessage = msgMeta.senderParentId;
      }
    }
  }

  // 2. 合并 Hook 实时事件
  const hookEventsByCid = await readHookEvents(dataDir, {
    useSqlite: options.useSqliteHooks,
  });
  for (const [cid, events] of hookEventsByCid.entries()) {
    if (!isValidConversationId(cid) || events.length === 0) {
      continue;
    }
    const node = getOrCreateNode(nodes, cid);
    node.hooks.push(...events);
    for (const ev of events) {
      if (ev.workspacePath && !node.workspacePath) {
        node.workspacePath = ev.workspacePath;
      }
    }
  }

  // 3. 第 4 级：可选只读 conversation_summaries.db
  const sqliteSummaryPath =
    options.sqliteSummaryPath === undefined
      ? path.join(homeDir, ".gemini", "antigravity", "conversation_summaries.db")
      : options.sqliteSummaryPath;

  const sqliteSummaries = await readSqliteSummariesSafe(sqliteSummaryPath);
  for (const item of sqliteSummaries) {
    const node = nodes.get(item.id);
    if (!node) {
      continue;
    }
    if (item.title && !node.titleHint) {
      node.titleHint = item.title;
    }
    if (item.parentId && !node.parentBySqliteOrService) {
      node.parentBySqliteOrService = item.parentId;
    }
    if (item.rootId && !node.rootBySqliteOrService) {
      node.rootBySqliteOrService = item.rootId;
    }
    if (item.runState && !node.conversationRunState) {
      node.conversationRunState = item.runState;
    }
    if (item.lastModifiedMs && item.lastModifiedMs > node.sqliteModifiedMs) {
      node.sqliteModifiedMs = item.lastModifiedMs;
    }
  }

  // 4. 第 4 级：可选 ConversationService（带防环递归）
  let serviceClient: ConversationServiceClient | null =
    options.conversationServiceClient === undefined
      ? env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN
        ? createHttpConversationServiceClient(
            env.ANTIGRAVITY_LS_ADDRESS,
            env.ANTIGRAVITY_CSRF_TOKEN,
          )
        : null
      : options.conversationServiceClient;

  if (serviceClient) {
    const remoteConvs = await discoverRemoteConversations(serviceClient, [
      ...nodes.keys(),
    ]);
    for (const rc of remoteConvs) {
      const node = getOrCreateNode(nodes, rc.id);
      node.fromService = true;
      if (rc.annotations?.title) {
        node.titleHint = rc.annotations.title;
      } else if (rc.state?.summary && !node.titleHint) {
        node.titleHint = rc.state.summary;
      }
      if (
        rc.metadata?.parentConversationId &&
        isValidConversationId(rc.metadata.parentConversationId)
      ) {
        node.parentBySqliteOrService = rc.metadata.parentConversationId;
      }
      if (
        rc.metadata?.rootConversationId &&
        isValidConversationId(rc.metadata.rootConversationId)
      ) {
        node.rootBySqliteOrService = rc.metadata.rootConversationId;
      }
      if (rc.state?.runState) {
        node.conversationRunState = rc.state.runState;
      }
      const updateMs = parseIsoMs(rc.state?.updateTime);
      if (updateMs > node.remoteUpdateMs) {
        node.remoteUpdateMs = updateMs;
      }
    }
  }

  // 过滤无任何实质数据的节点
  const activeNodes = new Map<string, MutableAgentNode>();
  for (const [id, node] of nodes.entries()) {
    if (isMeaningfulNode(node)) {
      activeNodes.set(id, node);
    }
  }

  // 计算直接父节点与最终 rootId
  const parentMap = new Map<string, string | null>();
  for (const [id, node] of activeNodes.entries()) {
    const directParent = resolveDirectParentId(node);
    // 防止在 send_message 双向沟通场景中误把根会话挂到子会话名下
    if (
      directParent &&
      directParent === node.parentByTranscriptSendMessage &&
      !node.parentBySubagentJson &&
      !node.parentByTranscriptInvoke &&
      !node.parentBySystemMessage &&
      !node.parentBySqliteOrService
    ) {
      // 如果目标(node)自己拥有子代理，或者候选父节点把 node 当成自己的父节点，则不反向挂载
      const candidateParent = activeNodes.get(directParent);
      const candidateParentParent = candidateParent
        ? resolveDirectParentId(candidateParent)
        : null;
      if (candidateParentParent === id) {
        parentMap.set(id, null);
        continue;
      }
    }
    parentMap.set(id, directParent);
  }

  // 构建连通会话树分组（支持确定性断环合并）
  const trees = buildConnectedTrees(activeNodes, parentMap);

  const thresholdsOverride: Partial<StateMachineThresholds> = {
    ...options.thresholdsOverride,
    ...(options.idleThresholdMs !== undefined
      ? { idleThresholdMs: options.idleThresholdMs }
      : {}),
  };

  // 为每棵树预计算摘要用于列表排序与切换
  const sessionSummaries: SessionTreeSummary[] = [];
  const reconciledByRoot = new Map<
    string,
    {
      summary: SessionTreeSummary;
      agents: OfficeSnapshot["agents"];
      deskCount: number;
      nextStates: Map<string, PreviousAgentState>;
    }
  >();

  for (const [rootId, members] of trees.entries()) {
    const rootNode = activeNodes.get(rootId) ?? members[0];
    if (!rootNode) {
      continue;
    }

    // 计算每个成员是否有活跃子代理
    const childIdsByParent = new Map<string, string[]>();
    for (const m of members) {
      const p = parentMap.get(m.id);
      if (p) {
        const arr = childIdsByParent.get(p);
        if (arr) {
          arr.push(m.id);
        } else {
          childIdsByParent.set(p, [m.id]);
        }
      }
    }

    const rawInputs: RawAgentInput[] = members.map((m) => {
      const isRoot = m.id === rootId;
      const pId = isRoot ? null : parentMap.get(m.id) ?? rootId;
      const childIds = childIdsByParent.get(m.id) ?? [];
      const hasActiveChildren = childIds.some((cid) => {
        const cNode = activeNodes.get(cid);
        return (
          cNode !== undefined &&
          cNode.subagentState !== "SUBAGENT_STATE_KILLED" &&
          cNode.conversationRunState !== "RUN_STATE_IDLE"
        );
      });
      return toRawAgentInput(m, pId, rootId, isRoot, hasActiveChildren);
    });

    const reconciled = reconcileAgentStates(
      rawInputs,
      options.previousStates,
      nowMs,
      thresholdsOverride,
    );

    const activeCount = reconciled.agents.filter((a) => a.logicalActive).length;
    const maxMemberTs = reconciled.agents.reduce(
      (max, a) => (a.lastActiveAt > max ? a.lastActiveAt : max),
      0,
    );
    const workspaceRaw =
      members.find((m) => m.workspacePath)?.workspacePath ?? null;

    const summary: SessionTreeSummary = {
      rootId,
      title: deriveSessionTitle(rootNode, members),
      workspaceName: deriveWorkspaceName(workspaceRaw),
      agentCount: reconciled.agents.length,
      activeCount,
      lastActiveAt: maxMemberTs,
      source: "live",
    };

    sessionSummaries.push(summary);
    reconciledByRoot.set(rootId, {
      summary,
      agents: reconciled.agents,
      deskCount: reconciled.deskCount,
      nextStates: reconciled.nextStates,
    });
  }

  // 按最新活跃时间降序排列
  sessionSummaries.sort((a, b) => {
    if (b.lastActiveAt !== a.lastActiveAt) {
      return b.lastActiveAt - a.lastActiveAt;
    }
    return a.rootId.localeCompare(b.rootId);
  });

  const targetRootId =
    options.selectedRootId && reconciledByRoot.has(options.selectedRootId)
      ? options.selectedRootId
      : sessionSummaries[0]?.rootId ?? null;

  const selectedTree = targetRootId
    ? reconciledByRoot.get(targetRootId) ?? null
    : null;

  let snapshot: OfficeSnapshot = {
    schemaVersion: 1,
    generatedAt: nowMs,
    mode: "live",
    redacted: false,
    activeSession: selectedTree ? selectedTree.summary : null,
    sessions: sessionSummaries,
    agents: selectedTree ? selectedTree.agents : [],
    deskCount: selectedTree ? selectedTree.deskCount : 0,
  };

  if (options.redact) {
    snapshot = redactSnapshot(snapshot, true);
  }

  return {
    snapshot,
    nextStates: selectedTree ? selectedTree.nextStates : new Map(),
  };
}
