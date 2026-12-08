import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePluginDataDir } from "../shared/data-dir.ts";
import {
  DEFAULT_DEMO_SCENARIO,
  getDemoSnapshotAtStep,
} from "../shared/demo-scenarios.ts";
import { isIdleState } from "../shared/state-machine.ts";
import type {
  DemoControlRequest,
  OfficeSnapshot,
  PreviousAgentState,
  ThemeOverride,
  UserPreferences,
} from "../shared/types.ts";
import {
  discoverOfficeSnapshot,
  type ConversationServiceClient,
} from "./session-discovery.ts";

export const UI_RESOURCE_URI = "ui://teamwork-office/index.html";
export const UI_RESOURCE_MIME = "text/html;profile=mcp-app";
export const MAX_UI_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_TOOL_RESULT_BYTES = 768 * 1024; // 安全远低于 1 MiB 宿主上限

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2026-01-26",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

const UI_RESOURCE_META = {
  ui: {
    prefersBorder: false,
    csp: {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    },
  },
} as const;

export interface McpServerOptions {
  dataDir?: string;
  roots?: readonly string[];
  sqliteSummaryPath?: string | null;
  uiHtmlProvider?: () => string | Promise<string>;
  conversationServiceClient?: ConversationServiceClient | null;
  pluginRoot?: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  useSqliteHooks?: boolean;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface ToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta: Record<string, unknown>;
}

export interface McpServerInstance {
  handleMessage(message: unknown): Promise<JsonRpcResponse | null>;
  listTools(): ToolDefinition[];
  getPreferences(): Promise<UserPreferences>;
  getDemoState(): { stepIndex: number; playing: boolean };
}

export type FramingMode = "ndjson" | "content-length";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getDefaultPreferences(): UserPreferences {
  return {
    redact: false,
    demoMode: false,
    themeOverride: "auto",
  };
}

function normalizeThemeOverride(value: unknown): ThemeOverride | undefined {
  if (value === "auto" || value === "light" || value === "dark") {
    return value;
  }
  return undefined;
}

async function readPreferencesFile(filePath: string): Promise<UserPreferences> {
  const defaults = getDefaultPreferences();
  if (!fs.existsSync(filePath)) {
    return defaults;
  }
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return defaults;
    }
    const prefs: UserPreferences = {
      redact: typeof parsed.redact === "boolean" ? parsed.redact : defaults.redact,
      demoMode:
        typeof parsed.demoMode === "boolean" ? parsed.demoMode : defaults.demoMode,
      themeOverride:
        normalizeThemeOverride(parsed.themeOverride) ?? defaults.themeOverride,
    };
    if (typeof parsed.selectedRootId === "string" && parsed.selectedRootId.length > 0) {
      prefs.selectedRootId = parsed.selectedRootId;
    }
    return prefs;
  } catch {
    return defaults;
  }
}

async function writePreferencesAtomic(
  filePath: string,
  prefs: UserPreferences,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(prefs, null, 2), "utf8");
  await fsp.rename(tmpPath, filePath);
}

function tailSlice<T>(items: readonly T[], limit: number): T[] {
  if (limit <= 0) {
    return [];
  }
  return items.slice(-limit);
}

function enforceResultPayloadLimit(
  snapshot: OfficeSnapshot,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const targetMaxBytes = MAX_TOOL_RESULT_BYTES - 16 * 1024;
  const buildStructured = (snap: OfficeSnapshot): Record<string, unknown> => ({
    ...snap,
    ...(extra ?? {}),
  });

  let current = snapshot;
  let structured = buildStructured(current);
  let size = Buffer.byteLength(JSON.stringify(structured), "utf8");
  if (size <= targetMaxBytes) {
    return structured;
  }

  const stages = [
    { logs: 30, traces: 20, detailChars: 800, argsChars: 200 },
    { logs: 10, traces: 8, detailChars: 400, argsChars: 120 },
    { logs: 3, traces: 2, detailChars: 200, argsChars: 80 },
    { logs: 0, traces: 0, detailChars: 0, argsChars: 0 },
  ] as const;

  for (const stage of stages) {
    current = {
      ...current,
      agents: current.agents.map((a) => ({
        ...a,
        logs: tailSlice(a.logs, stage.logs).map((l) => ({
          ...l,
          summary: l.summary.slice(0, 120),
          detail: l.detail.slice(0, stage.detailChars),
        })),
        toolTraces: tailSlice(a.toolTraces, stage.traces).map((t) => ({
          ...t,
          argsSummary: t.argsSummary.slice(0, stage.argsChars),
          error: t.error ? t.error.slice(0, 120) : null,
        })),
      })),
    };
    structured = buildStructured(current);
    size = Buffer.byteLength(JSON.stringify(structured), "utf8");
    if (size <= targetMaxBytes) {
      return structured;
    }
  }

  // 极端情况（如数百个子代理或超长 sessions 列表）：先精简气泡与角色名，再限制 sessions/agents 数量
  current = {
    ...current,
    sessions: current.sessions.slice(0, 50).map((s) => ({
      ...s,
      title: s.title.slice(0, 80),
      workspaceName: s.workspaceName.slice(0, 80),
    })),
    agents: current.agents.map((a) => ({
      ...a,
      role: a.role.slice(0, 48),
      typeName: a.typeName.slice(0, 48),
      bubble: {
        mode: a.bubble.mode,
        inText: a.bubble.inText.slice(0, 48),
        toolText: a.bubble.toolText.slice(0, 36),
        outText: a.bubble.outText.slice(0, 48),
        loungeText: a.bubble.loungeText.slice(0, 48),
      },
      logs: [],
      toolTraces: [],
    })),
  };
  structured = buildStructured(current);
  size = Buffer.byteLength(JSON.stringify(structured), "utf8");
  if (size <= targetMaxBytes) {
    return structured;
  }

  // 仍超限时按比例缩减 agents 数量（优先保留 root 与最活跃成员）
  let maxAgents = current.agents.length;
  while (maxAgents > 1 && size > targetMaxBytes) {
    maxAgents = Math.max(1, Math.floor(maxAgents * 0.6));
    const trimmedSnap: OfficeSnapshot = {
      ...current,
      agents: current.agents.slice(0, maxAgents),
      deskCount: current.agents
        .slice(0, maxAgents)
        .filter((a) => a.seatedAtDesk).length,
    };
    structured = buildStructured(trimmedSnap);
    size = Buffer.byteLength(JSON.stringify(structured), "utf8");
  }

  return structured;
}

function buildToolTextSummary(snapshot: OfficeSnapshot): string {
  const modeLabel = snapshot.mode === "demo" ? "演示沙盒" : "实时监控";
  const sessionTitle = snapshot.activeSession?.title ?? "暂无活跃协同会话";
  const workingCount = snapshot.agents.filter((a) => a.seatedAtDesk).length;
  const idleCount = snapshot.agents.length - workingCount;
  return `[Teamwork 办公室 | ${modeLabel}] 当前会话：${sessionTitle}；智能体总数 ${snapshot.agents.length}（工位工作中 ${workingCount}，茶水间/花园摸鱼 ${idleCount}，逻辑工位数 ${snapshot.deskCount}）。`;
}

export function getToolDefinitions(): ToolDefinition[] {
  return [
    {
      name: "open_teamwork_office",
      title: "Teamwork 办公室",
      description:
        "打开像素风 Teamwork 办公室可视化面板，实时查看多智能体工位工作状态、输入输出流与空闲摸鱼散步动态。",
      inputSchema: {
        type: "object",
        properties: {
          conversationId: {
            type: "string",
            description: "可选：指定要聚焦查看的根会话 ID",
          },
          demoMode: {
            type: "boolean",
            description: "可选：是否开启演示/沙盒模式",
          },
          redact: {
            type: "boolean",
            description: "可选：是否开启一键隐私脱敏",
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { resourceUri: UI_RESOURCE_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Teamwork 办公室" },
            { type: "global", title: "Teamwork 办公室" },
          ],
        },
      },
    },
    {
      name: "teamwork_list_sessions",
      title: "列出协同会话树",
      description: "发现并列出本地所有 /teamwork 主从会话树摘要（仅限 App 调用）。",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "teamwork_get_snapshot",
      title: "获取办公室实时快照",
      description:
        "拉取指定会话树或演示剧本的完整 OfficeSnapshot（含动态工位、气泡与日志轨迹，仅限 App 调用）。",
      inputSchema: {
        type: "object",
        properties: {
          rootConversationId: { type: "string" },
          redact: { type: "boolean" },
          demoMode: { type: "boolean" },
          demoStep: { type: "number" },
          idleThresholdMs: { type: "number" },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "teamwork_set_preferences",
      title: "保存面板偏好设置",
      description:
        "将脱敏开关、演示模式、选中会话与主题偏好持久化到插件数据目录（仅限 App 调用）。",
      inputSchema: {
        type: "object",
        properties: {
          redact: { type: "boolean" },
          demoMode: { type: "boolean" },
          selectedRootId: { type: "string" },
          themeOverride: {
            type: "string",
            enum: ["auto", "light", "dark"],
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "teamwork_control_demo",
      title: "控制演示剧本播放",
      description:
        "控制沙盒演示剧本的重置、单步推进、跳转幕次或唤醒摸鱼智能体（仅限 App 调用）。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["reset", "step", "jump", "trigger_wake"],
          },
          stepIndex: { type: "number" },
          agentId: { type: "string" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
  ];
}

function hasPluginRootMarker(dirPath: string): boolean {
  return (
    fs.existsSync(path.join(dirPath, "dist", "ui", "index.html")) ||
    fs.existsSync(path.join(dirPath, "plugin.json"))
  );
}

function resolveDefaultPluginRoot(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const isDist = path.basename(here).toLowerCase() === "dist";
    const candidates = isDist
      ? [
          path.resolve(here, ".."),
          path.resolve(here, "..", ".."),
          process.cwd(),
        ]
      : [
          path.resolve(here, "..", ".."),
          path.resolve(here, ".."),
          process.cwd(),
        ];

    for (const candidate of candidates) {
      if (hasPluginRootMarker(candidate)) {
        return candidate;
      }
    }
    return candidates[0] ?? process.cwd();
  } catch {
    return process.cwd();
  }
}

async function loadUiHtml(
  options: McpServerOptions,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  let html: string | null = null;

  if (options.uiHtmlProvider) {
    html = await options.uiHtmlProvider();
  } else if (
    typeof env.TEAMWORK_OFFICE_UI_HTML === "string" &&
    env.TEAMWORK_OFFICE_UI_HTML.trim().length > 0
  ) {
    const candidate = env.TEAMWORK_OFFICE_UI_HTML.trim();
    if (fs.existsSync(candidate)) {
      html = await fsp.readFile(candidate, "utf8");
    } else if (candidate.includes("<")) {
      html = candidate;
    } else {
      throw new Error(`找不到 TEAMWORK_OFFICE_UI_HTML 指定文件: ${candidate}`);
    }
  } else {
    const pluginRoot =
      options.pluginRoot ??
      (typeof env.PLUGIN_ROOT === "string" && env.PLUGIN_ROOT.trim().length > 0
        ? env.PLUGIN_ROOT.trim()
        : resolveDefaultPluginRoot());
    const distUiPath = path.join(pluginRoot, "dist", "ui", "index.html");
    if (!fs.existsSync(distUiPath)) {
      throw new Error(`找不到离线 UI 资源文件: ${distUiPath}`);
    }
    html = await fsp.readFile(distUiPath, "utf8");
  }

  const byteLen = Buffer.byteLength(html, "utf8");
  if (byteLen <= 0 || byteLen >= MAX_UI_HTML_BYTES) {
    throw new Error(
      `UI HTML 体积不合法 (${byteLen} bytes)，必须 > 0 且 < ${MAX_UI_HTML_BYTES} bytes`,
    );
  }
  return html;
}

function jsonRpcOk(id: string | number | null, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

/**
 * 创建可测试、零外部依赖的 MCP Server 实例。
 */
export function createMcpServer(
  options: McpServerOptions = {},
): McpServerInstance {
  const env = options.env ?? process.env;
  const nowFn = options.now ?? Date.now;
  const dataDir =
    options.dataDir ?? resolvePluginDataDir(process.argv, env, os.homedir());
  const prefsPath = path.join(dataDir, "preferences.json");

  let previousStates = new Map<string, PreviousAgentState>();
  let demoStepIndex = 0;
  let demoPlaying = false;
  let pendingWakeAgentId: string | undefined;

  async function getPreferences(): Promise<UserPreferences> {
    return readPreferencesFile(prefsPath);
  }

  async function buildSnapshot(params: {
    rootConversationId?: string;
    redact?: boolean;
    demoMode?: boolean;
    demoStep?: number;
    idleThresholdMs?: number;
    updatePreviousStates?: boolean;
  }): Promise<{ snapshot: OfficeSnapshot; preferences: UserPreferences }> {
    const prefs = await getPreferences();
    const useDemo = params.demoMode ?? prefs.demoMode;
    const useRedact = params.redact ?? prefs.redact;
    const nowMs = nowFn();

    if (useDemo) {
      const step = params.demoStep ?? demoStepIndex;
      const wakeId = pendingWakeAgentId;
      pendingWakeAgentId = undefined;
      const snapshot = getDemoSnapshotAtStep(step, {
        redact: useRedact,
        playing: demoPlaying,
        nowMs,
        wakeAgentId: wakeId,
      });
      return { snapshot, preferences: prefs };
    }

    const selectedRootId = params.rootConversationId ?? prefs.selectedRootId;
    const discovery = await discoverOfficeSnapshot({
      roots: options.roots,
      dataDir,
      sqliteSummaryPath: options.sqliteSummaryPath,
      conversationServiceClient: options.conversationServiceClient,
      env,
      nowMs,
      idleThresholdMs: params.idleThresholdMs,
      previousStates,
      selectedRootId,
      redact: useRedact,
      useSqliteHooks: options.useSqliteHooks,
    });
    if (params.updatePreviousStates !== false) {
      previousStates = discovery.nextStates;
    }

    return {
      snapshot: discovery.snapshot,
      preferences: prefs,
    };
  }

  async function handleToolCall(
    name: string,
    rawArgs: unknown,
  ): Promise<{
    content: Array<{ type: "text"; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  }> {
    const args = isPlainObject(rawArgs) ? rawArgs : {};

    if (name === "open_teamwork_office") {
      const conversationId =
        typeof args.conversationId === "string" && args.conversationId.length > 0
          ? args.conversationId
          : undefined;
      const demoMode =
        typeof args.demoMode === "boolean" ? args.demoMode : undefined;
      const redact = typeof args.redact === "boolean" ? args.redact : undefined;

      const { snapshot, preferences } = await buildSnapshot({
        rootConversationId: conversationId,
        demoMode,
        redact,
      });

      return {
        content: [{ type: "text", text: buildToolTextSummary(snapshot) }],
        structuredContent: enforceResultPayloadLimit(snapshot, { preferences }),
      };
    }

    if (name === "teamwork_list_sessions") {
      const { snapshot } = await buildSnapshot({
        demoMode: false,
        updatePreviousStates: false,
      });
      return {
        content: [
          {
            type: "text",
            text: `共发现 ${snapshot.sessions.length} 个协同会话树。`,
          },
        ],
        structuredContent: {
          sessions: snapshot.sessions,
          activeRootId: snapshot.activeSession?.rootId ?? null,
        },
      };
    }

    if (name === "teamwork_get_snapshot") {
      const rootConversationId =
        typeof args.rootConversationId === "string" &&
        args.rootConversationId.length > 0
          ? args.rootConversationId
          : undefined;
      const redact = typeof args.redact === "boolean" ? args.redact : undefined;
      const demoMode =
        typeof args.demoMode === "boolean" ? args.demoMode : undefined;
      const demoStep =
        typeof args.demoStep === "number" && Number.isFinite(args.demoStep)
          ? Math.trunc(args.demoStep)
          : undefined;
      const idleThresholdMs =
        typeof args.idleThresholdMs === "number" &&
        Number.isFinite(args.idleThresholdMs)
          ? args.idleThresholdMs
          : undefined;

      const { snapshot, preferences } = await buildSnapshot({
        rootConversationId,
        redact,
        demoMode,
        demoStep,
        idleThresholdMs,
      });

      return {
        content: [{ type: "text", text: buildToolTextSummary(snapshot) }],
        structuredContent: enforceResultPayloadLimit(snapshot, { preferences }),
      };
    }

    if (name === "teamwork_set_preferences") {
      const current = await getPreferences();
      const next: UserPreferences = {
        redact: typeof args.redact === "boolean" ? args.redact : current.redact,
        demoMode:
          typeof args.demoMode === "boolean" ? args.demoMode : current.demoMode,
        themeOverride:
          normalizeThemeOverride(args.themeOverride) ?? current.themeOverride,
      };
      if (typeof args.selectedRootId === "string") {
        if (args.selectedRootId.trim().length > 0) {
          next.selectedRootId = args.selectedRootId.trim();
        }
      } else if (current.selectedRootId) {
        next.selectedRootId = current.selectedRootId;
      }

      await writePreferencesAtomic(prefsPath, next);
      return {
        content: [
          {
            type: "text",
            text: `已保存偏好设置（脱敏=${next.redact ? "开启" : "关闭"}，演示=${next.demoMode ? "开启" : "关闭"}）。`,
          },
        ],
        structuredContent: {
          preferences: next,
        },
      };
    }

    if (name === "teamwork_control_demo") {
      const action = args.action as DemoControlRequest["action"];
      const totalSteps = DEFAULT_DEMO_SCENARIO.steps.length;

      if (action === "reset") {
        demoStepIndex = 0;
        demoPlaying = false;
        pendingWakeAgentId = undefined;
      } else if (action === "step") {
        demoStepIndex = (demoStepIndex + 1) % totalSteps;
        pendingWakeAgentId = undefined;
      } else if (action === "jump") {
        const rawStep =
          typeof args.stepIndex === "number" && Number.isFinite(args.stepIndex)
            ? Math.trunc(args.stepIndex)
            : 0;
        demoStepIndex = ((rawStep % totalSteps) + totalSteps) % totalSteps;
        pendingWakeAgentId = undefined;
      } else if (action === "trigger_wake") {
        const requestedAgent =
          typeof args.agentId === "string" && args.agentId.trim().length > 0
            ? args.agentId.trim()
            : undefined;
        if (requestedAgent) {
          pendingWakeAgentId = requestedAgent;
        } else {
          const currentStepSnap = getDemoSnapshotAtStep(demoStepIndex);
          const firstIdle = currentStepSnap.agents.find((a) =>
            isIdleState(a.state),
          );
          pendingWakeAgentId = firstIdle?.id;
        }
      } else {
        return {
          isError: true,
          content: [{ type: "text", text: `未知演示控制动作: ${String(action)}` }],
        };
      }

      const prefs = await getPreferences();
      const wakeTarget = pendingWakeAgentId;
      pendingWakeAgentId = undefined;
      const snapshot = getDemoSnapshotAtStep(demoStepIndex, {
        redact: prefs.redact,
        playing: demoPlaying,
        nowMs: nowFn(),
        wakeAgentId: wakeTarget,
      });

      return {
        content: [{ type: "text", text: buildToolTextSummary(snapshot) }],
        structuredContent: enforceResultPayloadLimit(snapshot, {
          preferences: prefs,
          demoState: { stepIndex: demoStepIndex, playing: demoPlaying },
        }),
      };
    }

    return {
      isError: true,
      content: [{ type: "text", text: `未知工具: ${name}` }],
    };
  }

  async function handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isPlainObject(message) || typeof message.method !== "string") {
      return jsonRpcError(null, -32600, "Invalid Request");
    }

    const hasId =
      message.id !== undefined &&
      (typeof message.id === "string" ||
        typeof message.id === "number" ||
        message.id === null);
    const id = hasId ? (message.id as string | number | null) : null;
    const method = message.method;
    const params = isPlainObject(message.params) ? message.params : {};

    // Notifications (no id) do not receive responses
    if (!hasId) {
      return null;
    }

    try {
      if (method === "initialize") {
        const requested =
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : "2025-03-26";
        const negotiated = (
          SUPPORTED_PROTOCOL_VERSIONS as readonly string[]
        ).includes(requested)
          ? requested
          : "2025-03-26";
        return jsonRpcOk(id, {
          protocolVersion: negotiated,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: "teamwork-office",
            version: "0.1.0",
          },
        });
      }

      if (method === "ping") {
        return jsonRpcOk(id, {});
      }

      if (method === "resources/list") {
        return jsonRpcOk(id, {
          resources: [
            {
              uri: UI_RESOURCE_URI,
              name: "Teamwork 办公室",
              description:
                "像素风多智能体协同可视化 UI（支持侧边栏与全局全屏视图）",
              mimeType: UI_RESOURCE_MIME,
              _meta: UI_RESOURCE_META,
            },
          ],
        });
      }

      if (method === "resources/read") {
        const uri = typeof params.uri === "string" ? params.uri : "";
        if (uri !== UI_RESOURCE_URI) {
          return jsonRpcError(id, -32002, `未找到资源: ${uri}`);
        }
        const html = await loadUiHtml(options, env);
        return jsonRpcOk(id, {
          contents: [
            {
              uri: UI_RESOURCE_URI,
              mimeType: UI_RESOURCE_MIME,
              text: html,
              _meta: UI_RESOURCE_META,
            },
          ],
        });
      }

      if (method === "tools/list") {
        return jsonRpcOk(id, {
          tools: getToolDefinitions(),
        });
      }

      if (method === "tools/call") {
        const toolName = typeof params.name === "string" ? params.name : "";
        const result = await handleToolCall(toolName, params.arguments);
        return jsonRpcOk(id, result);
      }

      return jsonRpcError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return jsonRpcError(id, -32603, msg);
    }
  }

  return {
    handleMessage,
    listTools: getToolDefinitions,
    getPreferences,
    getDemoState: () => ({ stepIndex: demoStepIndex, playing: demoPlaying }),
  };
}

/**
 * 双向兼容 NDJSON 与 LSP Content-Length 帧的 stdio 解码器。
 */
export class StdioFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private lastMode: FramingMode = "ndjson";

  public feed(
    chunk: Buffer | string,
  ): Array<{ message: unknown; mode: FramingMode }> {
    const incoming =
      typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.buffer = Buffer.concat([this.buffer, incoming]);
    const frames: Array<{ message: unknown; mode: FramingMode }> = [];

    while (this.buffer.length > 0) {
      // 跳过前导空白/换行
      let offset = 0;
      while (
        offset < this.buffer.length &&
        (this.buffer[offset] === 0x20 ||
          this.buffer[offset] === 0x09 ||
          this.buffer[offset] === 0x0d ||
          this.buffer[offset] === 0x0a)
      ) {
        offset += 1;
      }
      if (offset > 0) {
        this.buffer = this.buffer.subarray(offset);
      }
      if (this.buffer.length === 0) {
        break;
      }

      const preview = this.buffer
        .subarray(0, Math.min(128, this.buffer.length))
        .toString("ascii");

      const firstByte = this.buffer[0];
      const looksLikeJsonStart = firstByte === 0x7b || firstByte === 0x5b; // '{' or '['
      const looksLikeLspHeader =
        !looksLikeJsonStart &&
        (/^(?:Content-Length|Content-Type)\s*:/i.test(preview) ||
          /^[A-Za-z]+-[A-Za-z0-9-]+\s*:/i.test(preview));

      if (looksLikeLspHeader) {
        const crlfSep = this.buffer.indexOf("\r\n\r\n");
        const lfSep = this.buffer.indexOf("\n\n");
        let headerEnd = -1;
        let sepLen = 0;
        if (crlfSep !== -1 && (lfSep === -1 || crlfSep < lfSep)) {
          headerEnd = crlfSep;
          sepLen = 4;
        } else if (lfSep !== -1) {
          headerEnd = lfSep;
          sepLen = 2;
        }

        if (headerEnd === -1) {
          break; // 等待完整 header 块直达空行分隔符
        }

        const headerStr = this.buffer.subarray(0, headerEnd).toString("ascii");
        const lenMatch = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch || !lenMatch[1]) {
          this.buffer = this.buffer.subarray(headerEnd + sepLen);
          continue;
        }

        const bodyLength = Number.parseInt(lenMatch[1], 10);
        const bodyStart = headerEnd + sepLen;
        if (this.buffer.length < bodyStart + bodyLength) {
          break; // 等待完整 body
        }

        const bodyBuf = this.buffer.subarray(bodyStart, bodyStart + bodyLength);
        this.buffer = this.buffer.subarray(bodyStart + bodyLength);
        this.lastMode = "content-length";

        try {
          const msg: unknown = JSON.parse(bodyBuf.toString("utf8"));
          frames.push({ message: msg, mode: "content-length" });
        } catch {
          frames.push({ message: null, mode: "content-length" });
        }
      } else {
        // 如果尚未收到换行且头部前缀恰好是标准 LSP header 的不完整前缀（如 "Content-"），先等更多字节
        const nlIdx = this.buffer.indexOf(0x0a);
        if (nlIdx === -1) {
          break;
        }
        const lineBuf = this.buffer.subarray(0, nlIdx);
        this.buffer = this.buffer.subarray(nlIdx + 1);
        const lineStr = lineBuf.toString("utf8").trim();
        if (lineStr.length === 0) {
          continue;
        }
        this.lastMode = "ndjson";
        try {
          const msg: unknown = JSON.parse(lineStr);
          frames.push({ message: msg, mode: "ndjson" });
        } catch {
          frames.push({ message: null, mode: "ndjson" });
        }
      }
    }

    return frames;
  }

  public getLastMode(): FramingMode {
    return this.lastMode;
  }
}

export function encodeStdioFrame(
  response: JsonRpcResponse,
  mode: FramingMode,
): Buffer {
  const jsonStr = JSON.stringify(response);
  if (mode === "content-length") {
    const body = Buffer.from(jsonStr, "utf8");
    const header = Buffer.from(
      `Content-Length: ${body.length}\r\n\r\n`,
      "ascii",
    );
    return Buffer.concat([header, body]);
  }
  return Buffer.from(`${jsonStr}\n`, "utf8");
}

export function startStdioServer(
  options: McpServerOptions = {},
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): McpServerInstance {
  const server = createMcpServer(options);
  const decoder = new StdioFrameDecoder();
  let queue: Promise<void> = Promise.resolve();

  input.on("data", (chunk: Buffer | string) => {
    const frames = decoder.feed(chunk);
    for (const frame of frames) {
      queue = queue.then(async () => {
        const resp = await server.handleMessage(frame.message);
        if (resp) {
          output.write(encodeStdioFrame(resp, frame.mode));
        }
      });
    }
  });

  return server;
}

function isExecutedAsServerMain(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(entryArg);
    if (selfPath === entryPath) {
      return true;
    }
  } catch {
    // ignore URL error
  }
  const base = path.basename(entryArg).toLowerCase();
  return base === "server.mjs" || base === "mcp-server.ts" || base === "mcp-server.js";
}

if (isExecutedAsServerMain()) {
  startStdioServer();
}
