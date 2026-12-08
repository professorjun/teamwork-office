import {
  App,
  PostMessageTransport,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

type McpUiHostContext = NonNullable<ReturnType<App["getHostContext"]>>;
type McpUiToolResultNotificationParams = Parameters<
  NonNullable<App["ontoolresult"]>
>[0];
import { getDemoSnapshotAtStep } from "../shared/demo-scenarios.ts";
import { redactSnapshot } from "../shared/redactor.ts";
import type {
  DemoControlRequest,
  OfficeSnapshot,
  SessionTreeSummary,
  ThemeOverride,
  UserPreferences,
} from "../shared/types.ts";

export type BridgeConnectionMode = "host" | "sandbox";

export interface HostBridgeCallbacks {
  onSnapshot: (snapshot: OfficeSnapshot, source: "poll" | "push" | "demo") => void;
  onSessions?: (sessions: SessionTreeSummary[]) => void;
  onPreferences?: (prefs: Partial<UserPreferences>) => void;
  onHostThemeChange?: (theme: "light" | "dark") => void;
  onModeChange?: (mode: BridgeConnectionMode) => void;
  onStatusText?: (text: string) => void;
}

export interface SnapshotQueryOptions {
  rootConversationId?: string;
  redact: boolean;
  demoMode: boolean;
  demoStep: number;
}

interface MockHostHook {
  onHostContextChanged?: (ctx: McpUiHostContext) => void;
  callTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}

interface WindowWithMockHost extends Window {
  __TEAMWORK_MOCK_HOST__?: boolean | MockHostHook;
}

const MAX_IN_FLIGHT_REQUESTS = 4;
const POLL_INTERVAL_MS = 1500;
const HOST_CONNECT_TIMEOUT_MS = 2200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractSessionsAndPrefs(
  obj: Record<string, unknown>,
): {
  sessions?: SessionTreeSummary[];
  preferences?: Partial<UserPreferences>;
} {
  return {
    sessions: Array.isArray(obj["sessions"])
      ? (obj["sessions"] as SessionTreeSummary[])
      : undefined,
    preferences: isRecord(obj["preferences"])
      ? (obj["preferences"] as Partial<UserPreferences>)
      : undefined,
  };
}

function parseSnapshotFromToolResult(
  result: unknown,
): {
  snapshot?: OfficeSnapshot;
  sessions?: SessionTreeSummary[];
  preferences?: Partial<UserPreferences>;
} {
  if (!isRecord(result)) {
    return {};
  }
  const structured = result["structuredContent"];
  if (isRecord(structured)) {
    if (structured["schemaVersion"] === 1 && Array.isArray(structured["agents"])) {
      const extra = extractSessionsAndPrefs(structured);
      return {
        snapshot: structured as unknown as OfficeSnapshot,
        sessions: extra.sessions ?? (structured["sessions"] as SessionTreeSummary[] | undefined),
        preferences: extra.preferences,
      };
    }
    const maybeSnap = structured["snapshot"];
    if (isRecord(maybeSnap) && maybeSnap["schemaVersion"] === 1) {
      const extra = extractSessionsAndPrefs(structured);
      return {
        snapshot: maybeSnap as unknown as OfficeSnapshot,
        sessions: extra.sessions,
        preferences: extra.preferences,
      };
    }
  }

  const content = result["content"];
  if (Array.isArray(content)) {
    for (const item of content) {
      if (isRecord(item) && item["type"] === "text" && typeof item["text"] === "string") {
        try {
          const parsed: unknown = JSON.parse(item["text"]);
          if (isRecord(parsed) && parsed["schemaVersion"] === 1 && Array.isArray(parsed["agents"])) {
            const extra = extractSessionsAndPrefs(parsed);
            return {
              snapshot: parsed as unknown as OfficeSnapshot,
              sessions: extra.sessions ?? (parsed["sessions"] as SessionTreeSummary[] | undefined),
              preferences: extra.preferences,
            };
          }
          if (
            isRecord(parsed) &&
            isRecord(parsed["snapshot"]) &&
            parsed["snapshot"]["schemaVersion"] === 1
          ) {
            const extra = extractSessionsAndPrefs(parsed);
            return {
              snapshot: parsed["snapshot"] as unknown as OfficeSnapshot,
              sessions: extra.sessions,
              preferences: extra.preferences,
            };
          }
        } catch {
          // 纯文本摘要非 JSON，跳过
        }
      }
    }
  }

  return {};
}

export class TeamworkHostBridge {
  private readonly callbacks: HostBridgeCallbacks;
  private app: App | null = null;
  private mode: BridgeConnectionMode = "sandbox";
  private hostTheme: "light" | "dark" = "light";
  private inFlightTotal = 0;
  private snapshotInFlight: Promise<void> | null = null;
  private pollTimer: number | null = null;
  private queryOptions: SnapshotQueryOptions = {
    redact: false,
    demoMode: true,
    demoStep: 0,
  };
  private localDemoPlaying = false;
  private localWakeAgentId: string | undefined = undefined;
  private localNowMsOverride: number | undefined = undefined;
  private localPrefVersion = 0;
  private hostPrefsSynced = false;
  private messageListenerBound: ((event: MessageEvent) => void) | null = null;

  constructor(callbacks: HostBridgeCallbacks) {
    this.callbacks = callbacks;
  }

  getMode(): BridgeConnectionMode {
    return this.mode;
  }

  getHostTheme(): "light" | "dark" {
    return this.hostTheme;
  }

  getInFlightCount(): number {
    return this.inFlightTotal;
  }

  async init(initialOptions: SnapshotQueryOptions): Promise<void> {
    this.queryOptions = { ...initialOptions };
    this.detectSystemThemeFallback();
    this.installWindowMessageListener();

    const win = window as WindowWithMockHost;
    const hasParentHost = win.parent !== win;
    const hasMockHook = isRecord(win.__TEAMWORK_MOCK_HOST__) &&
      typeof win.__TEAMWORK_MOCK_HOST__.callTool === "function";

    if (hasParentHost && !hasMockHook) {
      const connected = await this.tryConnectRealHost();
      if (connected) {
        this.mode = "host";
        this.callbacks.onModeChange?.("host");
        this.callbacks.onStatusText?.("已连接 Antigravity 宿主");
        await this.fetchSnapshotOnce("poll");
        return;
      }
    }

    this.mode = "sandbox";
    this.callbacks.onModeChange?.("sandbox");
    this.callbacks.onStatusText?.("离线沙盒模式（零外部依赖）");
    this.emitLocalDemoSnapshot();
  }

  private detectSystemThemeFallback(): void {
    try {
      if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
        this.hostTheme = "dark";
      } else {
        this.hostTheme = "light";
      }
    } catch {
      this.hostTheme = "light";
    }
  }

  private applyHostContext(ctx: McpUiHostContext | undefined): void {
    if (!ctx) {
      return;
    }
    if (ctx.theme === "light" || ctx.theme === "dark") {
      this.hostTheme = ctx.theme;
      applyDocumentTheme(ctx.theme);
      this.callbacks.onHostThemeChange?.(ctx.theme);
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    if (ctx.styles?.css?.fonts) {
      applyHostFonts(ctx.styles.css.fonts);
    }
  }

  private async tryConnectRealHost(): Promise<boolean> {
    const app = new App(
      { name: "teamwork-office", version: "0.1.0" },
      {},
      { autoResize: true },
    );

    app.onhostcontextchanged = (ctx) => {
      this.applyHostContext(ctx);
    };

    app.ontoolresult = (params: McpUiToolResultNotificationParams) => {
      const parsed = parseSnapshotFromToolResult(params);
      if (parsed.preferences) {
        this.hostPrefsSynced = true;
        this.callbacks.onPreferences?.(parsed.preferences);
      }
      if (parsed.sessions) {
        this.callbacks.onSessions?.(parsed.sessions);
      }
      if (parsed.snapshot) {
        const finalSnap = this.applyClientRedactionIfNeeded(parsed.snapshot);
        this.callbacks.onSnapshot(finalSnap, "push");
      }
    };

    app.onteardown = async () => {
      this.stopPolling();
      return {};
    };

    try {
      const transport = new PostMessageTransport(window.parent, window.parent);
      const connectPromise = app.connect(transport);
      let timerId: number | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timerId = window.setTimeout(() => {
          reject(new Error("Host handshake timeout"));
        }, HOST_CONNECT_TIMEOUT_MS);
      });
      await Promise.race([connectPromise, timeoutPromise]);
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
      this.app = app;
      this.applyHostContext(app.getHostContext());
      return true;
    } catch {
      this.app = null;
      return false;
    }
  }

  private installWindowMessageListener(): void {
    if (this.messageListenerBound !== null) {
      return;
    }
    this.messageListenerBound = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (!isRecord(data) || data["jsonrpc"] !== "2.0") {
        return;
      }
      const method = data["method"];
      const params = data["params"];
      if (method === "ui/notifications/host-context-changed" && isRecord(params)) {
        this.applyHostContext(params as McpUiHostContext);
      } else if (method === "ui/notifications/tool-result" && isRecord(params)) {
        const parsed = parseSnapshotFromToolResult(params);
        if (parsed.preferences) {
          this.hostPrefsSynced = true;
          this.callbacks.onPreferences?.(parsed.preferences);
        }
        if (parsed.sessions) {
          this.callbacks.onSessions?.(parsed.sessions);
        }
        if (parsed.snapshot) {
          const finalSnap = this.applyClientRedactionIfNeeded(parsed.snapshot);
          this.callbacks.onSnapshot(finalSnap, "push");
        }
      }
    };
    window.addEventListener("message", this.messageListenerBound);
  }

  updateQueryOptions(
    partial: Partial<SnapshotQueryOptions>,
    opts: { silent?: boolean; fromUser?: boolean } = {},
  ): void {
    if (opts.fromUser) {
      this.localPrefVersion += 1;
      this.hostPrefsSynced = true;
    }
    this.queryOptions = {
      ...this.queryOptions,
      ...partial,
    };
    if (!opts.silent && this.mode === "sandbox") {
      this.emitLocalDemoSnapshot();
    }
  }

  setLocalDemoPlaying(playing: boolean): void {
    this.localDemoPlaying = playing;
    if (this.mode === "sandbox") {
      this.emitLocalDemoSnapshot();
    }
  }

  startPolling(intervalMs = POLL_INTERVAL_MS): void {
    this.stopPolling();
    this.pollTimer = window.setInterval(() => {
      if (this.mode === "host") {
        void this.fetchSnapshotOnce("poll");
      }
    }, intervalMs);
  }

  stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private applyClientRedactionIfNeeded(snapshot: OfficeSnapshot): OfficeSnapshot {
    if (this.queryOptions.redact && !snapshot.redacted) {
      return redactSnapshot(snapshot, true);
    }
    return snapshot;
  }

  private emitLocalDemoSnapshot(): void {
    const raw = getDemoSnapshotAtStep(this.queryOptions.demoStep, {
      redact: this.queryOptions.redact,
      playing: this.localDemoPlaying,
      wakeAgentId: this.localWakeAgentId,
      nowMs: this.localNowMsOverride,
    });
    const finalSnap = this.applyClientRedactionIfNeeded(raw);
    this.callbacks.onSnapshot(finalSnap, "demo");
  }

  /**
   * Single-Flight 串行快照拉取：同一时刻最多 1 个 teamwork_get_snapshot 在途，
   * 总在途请求硬上限 <= 4。
   */
  async fetchSnapshotOnce(source: "poll" | "push" | "demo" = "poll"): Promise<void> {
    if (this.mode === "sandbox") {
      this.emitLocalDemoSnapshot();
      return;
    }
    if (this.snapshotInFlight !== null) {
      return;
    }
    if (this.inFlightTotal >= MAX_IN_FLIGHT_REQUESTS) {
      return;
    }

    const run = (async () => {
      this.inFlightTotal += 1;
      const reqPrefVersion = this.localPrefVersion;
      try {
        const toolArgs: Record<string, unknown> = {
          rootConversationId: this.queryOptions.rootConversationId,
        };
        if (this.hostPrefsSynced) {
          toolArgs["redact"] = this.queryOptions.redact;
          toolArgs["demoMode"] = this.queryOptions.demoMode;
          toolArgs["demoStep"] = this.queryOptions.demoStep;
        }
        const result = await this.callHostToolInternal(
          "teamwork_get_snapshot",
          toolArgs,
        );
        const parsed = parseSnapshotFromToolResult(result);
        if (parsed.preferences && reqPrefVersion === this.localPrefVersion) {
          this.hostPrefsSynced = true;
          this.callbacks.onPreferences?.(parsed.preferences);
        }
        if (parsed.sessions) {
          this.callbacks.onSessions?.(parsed.sessions);
        }
        if (parsed.snapshot) {
          const finalSnap = this.applyClientRedactionIfNeeded(parsed.snapshot);
          this.callbacks.onSnapshot(finalSnap, source);
        }
      } catch {
        // 单次轮询失败保持现有视图，等待下一周期重试
      } finally {
        this.inFlightTotal = Math.max(0, this.inFlightTotal - 1);
        this.snapshotInFlight = null;
      }
    })();

    this.snapshotInFlight = run;
    await run;
  }

  async refreshSessions(): Promise<SessionTreeSummary[]> {
    if (this.mode === "sandbox") {
      const snap = getDemoSnapshotAtStep(this.queryOptions.demoStep, {
        redact: this.queryOptions.redact,
        playing: this.localDemoPlaying,
      });
      this.callbacks.onSessions?.(snap.sessions);
      return snap.sessions;
    }
    if (this.inFlightTotal >= MAX_IN_FLIGHT_REQUESTS) {
      return [];
    }
    this.inFlightTotal += 1;
    try {
      const result = await this.callHostToolInternal("teamwork_list_sessions", {});
      if (isRecord(result) && isRecord(result["structuredContent"])) {
        const rawSessions = result["structuredContent"]["sessions"];
        if (Array.isArray(rawSessions)) {
          const sessions = rawSessions as SessionTreeSummary[];
          this.callbacks.onSessions?.(sessions);
          return sessions;
        }
      }
      return [];
    } catch {
      return [];
    } finally {
      this.inFlightTotal = Math.max(0, this.inFlightTotal - 1);
    }
  }

  async savePreferences(prefs: {
    redact?: boolean;
    demoMode?: boolean;
    selectedRootId?: string;
    themeOverride?: ThemeOverride;
  }): Promise<void> {
    this.localPrefVersion += 1;
    this.hostPrefsSynced = true;
    if (this.mode === "sandbox") {
      return;
    }
    if (this.inFlightTotal >= MAX_IN_FLIGHT_REQUESTS) {
      return;
    }
    this.inFlightTotal += 1;
    try {
      await this.callHostToolInternal("teamwork_set_preferences", prefs);
    } catch {
      // 偏好落盘失败不影响界面本地立即生效
    } finally {
      this.inFlightTotal = Math.max(0, this.inFlightTotal - 1);
    }
  }

  async controlDemo(req: DemoControlRequest): Promise<void> {
    if (req.action === "reset") {
      this.queryOptions.demoStep = 0;
      this.localWakeAgentId = undefined;
      this.localNowMsOverride = undefined;
    } else if (req.action === "step") {
      this.queryOptions.demoStep = (this.queryOptions.demoStep + 1) % 6;
      this.localWakeAgentId = undefined;
      this.localNowMsOverride = this.queryOptions.demoStep === 5 ? Date.now() : undefined;
    } else if (req.action === "jump" && req.stepIndex !== undefined) {
      this.queryOptions.demoStep = ((Math.trunc(req.stepIndex) % 6) + 6) % 6;
      this.localWakeAgentId = undefined;
      this.localNowMsOverride = this.queryOptions.demoStep === 5 ? Date.now() : undefined;
    } else if (req.action === "trigger_wake") {
      this.localWakeAgentId = req.agentId;
      this.localNowMsOverride = Date.now();
    }

    if (this.mode === "sandbox") {
      this.emitLocalDemoSnapshot();
      return;
    }

    if (this.inFlightTotal >= MAX_IN_FLIGHT_REQUESTS) {
      return;
    }
    this.inFlightTotal += 1;
    try {
      const result = await this.callHostToolInternal("teamwork_control_demo", {
        ...req,
      });
      const parsed = parseSnapshotFromToolResult(result);
      if (parsed.snapshot) {
        this.callbacks.onSnapshot(
          this.applyClientRedactionIfNeeded(parsed.snapshot),
          "push",
        );
      } else {
        await this.fetchSnapshotOnce("push");
      }
    } catch {
      this.emitLocalDemoSnapshot();
    } finally {
      this.inFlightTotal = Math.max(0, this.inFlightTotal - 1);
    }
  }

  private async callHostToolInternal(
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const win = window as WindowWithMockHost;
    if (isRecord(win.__TEAMWORK_MOCK_HOST__) && typeof win.__TEAMWORK_MOCK_HOST__.callTool === "function") {
      return win.__TEAMWORK_MOCK_HOST__.callTool(name, args);
    }
    if (!this.app) {
      throw new Error("Host app not connected");
    }
    return this.app.callServerTool({
      name,
      arguments: args,
    });
  }

  destroy(): void {
    this.stopPolling();
    if (this.messageListenerBound !== null) {
      window.removeEventListener("message", this.messageListenerBound);
      this.messageListenerBound = null;
    }
  }
}
