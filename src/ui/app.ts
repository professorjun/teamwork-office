import { applyDocumentTheme } from "@modelcontextprotocol/ext-apps";
import { DEFAULT_DEMO_SCENARIO } from "../shared/demo-scenarios.ts";
import { redactSnapshot, redactText } from "../shared/redactor.ts";
import type {
  AgentSnapshot,
  OfficeSnapshot,
  SessionTreeSummary,
  ThemeOverride,
  UserPreferences,
} from "../shared/types.ts";
import { DetailDrawer } from "./detail-drawer.ts";
import { TeamworkHostBridge } from "./host-bridge.ts";
import { OfficeRenderer } from "./office-renderer.ts";
import type { OfficeTheme } from "./pixel-sprites.ts";

interface AppState {
  demoMode: boolean;
  demoStep: number;
  demoPlaying: boolean;
  redact: boolean;
  themeOverride: ThemeOverride;
  hostTheme: OfficeTheme;
  selectedRootId: string | undefined;
  sessions: SessionTreeSummary[];
  rawSnapshot: OfficeSnapshot | null;
}

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required element #${id}`);
  }
  return el as T;
}

function bootstrap(): void {
  const canvas = getEl<HTMLCanvasElement>("office-canvas");
  const canvasScroll = getEl<HTMLDivElement>("canvas-scroll");
  const drawerEl = getEl<HTMLElement>("detail-drawer");
  const statusBadge = getEl<HTMLDivElement>("status-badge");
  const modePill = getEl<HTMLSpanElement>("bridge-mode-pill");
  const sessionSelect = getEl<HTMLSelectElement>("session-select");
  const btnDemoToggle = getEl<HTMLButtonElement>("btn-demo-toggle");
  const btnRedactToggle = getEl<HTMLButtonElement>("btn-redact-toggle");
  const btnThemeToggle = getEl<HTMLButtonElement>("btn-theme-toggle");
  const demoBar = getEl<HTMLElement>("demo-bar");
  const demoStepLabel = getEl<HTMLSpanElement>("demo-step-label");
  const btnDemoPrev = getEl<HTMLButtonElement>("btn-demo-prev");
  const btnDemoPlay = getEl<HTMLButtonElement>("btn-demo-play");
  const btnDemoNext = getEl<HTMLButtonElement>("btn-demo-next");
  const btnDemoWake = getEl<HTMLButtonElement>("btn-demo-wake");

  const state: AppState = {
    demoMode: true,
    demoStep: 0,
    demoPlaying: false,
    redact: false,
    themeOverride: "auto",
    hostTheme: "light",
    selectedRootId: undefined,
    sessions: [],
    rawSnapshot: null,
  };

  let playTimer: number | null = null;
  let lastBadgeRenderedDesks = -1;

  const drawer = new DetailDrawer(drawerEl, () => {
    renderer.setSelectedAgentId(null);
  });

  const renderer = new OfficeRenderer(
    canvas,
    (agent: AgentSnapshot) => {
      const viewAgent = getDisplayedAgent(agent.id) ?? agent;
      drawer.open(viewAgent, state.redact);
    },
    () => {
      if (state.rawSnapshot) {
        updateStatusBadge(getDisplayedSnapshot());
      }
    },
  );

  function getDisplayedSnapshot(): OfficeSnapshot | null {
    if (!state.rawSnapshot) {
      return null;
    }
    if (state.redact && !state.rawSnapshot.redacted) {
      return redactSnapshot(state.rawSnapshot, true);
    }
    return state.rawSnapshot;
  }

  function getDisplayedAgent(agentId: string): AgentSnapshot | null {
    const snap = getDisplayedSnapshot();
    if (!snap) {
      return null;
    }
    return snap.agents.find((a) => a.id === agentId) ?? null;
  }

  function resolveEffectiveTheme(): OfficeTheme {
    if (state.themeOverride === "light" || state.themeOverride === "dark") {
      return state.themeOverride;
    }
    return state.hostTheme;
  }

  function syncTheme(): void {
    const effective = resolveEffectiveTheme();
    document.documentElement.setAttribute("data-theme", effective);
    applyDocumentTheme(effective);
    renderer.setTheme(effective);

    const labelMap: Record<ThemeOverride, string> = {
      auto: "主题：跟随宿主",
      light: "主题：白天暖阳",
      dark: "主题：深夜加班",
    };
    btnThemeToggle.textContent = labelMap[state.themeOverride];
    btnThemeToggle.dataset["themeOverride"] = state.themeOverride;
  }

  function syncToolbarControls(): void {
    btnDemoToggle.textContent = state.demoMode
      ? "演示/沙盒：开"
      : "演示/沙盒：关";
    btnDemoToggle.classList.toggle("active", state.demoMode);
    btnDemoToggle.setAttribute("aria-pressed", String(state.demoMode));

    btnRedactToggle.textContent = state.redact
      ? "隐私脱敏：开"
      : "隐私脱敏：关";
    btnRedactToggle.classList.toggle("active", state.redact);
    btnRedactToggle.setAttribute("aria-pressed", String(state.redact));

    demoBar.classList.toggle("hidden", !state.demoMode);
    btnDemoPlay.textContent = state.demoPlaying ? "暂停播放" : "自动播放";
    btnDemoPlay.classList.toggle("primary", state.demoPlaying);
  }

  function updateStatusBadge(snap: OfficeSnapshot | null): void {
    if (!snap) {
      statusBadge.textContent = "工作中 0 / 摸鱼中 0 / 工位数 0";
      return;
    }
    const active = snap.agents.filter((a) => a.logicalActive).length;
    const lounge = snap.agents.length - active;
    const dbg = renderer.getDebugState();
    lastBadgeRenderedDesks = dbg.renderedDeskCount;
    statusBadge.textContent = `工作中 ${active} / 摸鱼中 ${lounge} / 工位数 ${dbg.renderedDeskCount}`;

    if (snap.demoMeta) {
      const stepInfo = DEFAULT_DEMO_SCENARIO.steps[snap.demoMeta.stepIndex];
      const title = stepInfo ? stepInfo.title : "";
      demoStepLabel.textContent = `第 ${snap.demoMeta.stepIndex + 1} 幕 / 共 ${snap.demoMeta.totalSteps} 幕 · ${title}`;
    }
  }

  function updateSessionSelect(sessions: SessionTreeSummary[], activeRootId?: string): void {
    state.sessions = sessions;
    const currentVal = activeRootId ?? state.selectedRootId ?? sessionSelect.value;
    sessionSelect.innerHTML = "";
    if (sessions.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "暂无可观测会话";
      sessionSelect.appendChild(opt);
      return;
    }
    for (const s of sessions) {
      const opt = document.createElement("option");
      opt.value = s.rootId;
      const rawTitle = s.title || s.workspaceName || s.rootId;
      const safeTitle = redactText(rawTitle, state.redact);
      const prefix = s.source === "demo" ? "[演示] " : "";
      opt.textContent = `${prefix}${safeTitle} (${s.activeCount}/${s.agentCount})`;
      if (s.rootId === currentVal) {
        opt.selected = true;
      }
      sessionSelect.appendChild(opt);
    }
  }

  function handleIncomingSnapshot(snapshot: OfficeSnapshot): void {
    state.rawSnapshot = snapshot;
    if (snapshot.demoMeta) {
      state.demoStep = snapshot.demoMeta.stepIndex;
    }
    const displaySnap = getDisplayedSnapshot();
    if (!displaySnap) {
      return;
    }

    renderer.updateSnapshot(displaySnap);
    updateSessionSelect(displaySnap.sessions, displaySnap.activeSession?.rootId);
    updateStatusBadge(displaySnap);

    const selectedId = drawer.getSelectedAgentId();
    if (selectedId) {
      const updated = displaySnap.agents.find((a) => a.id === selectedId) ?? null;
      if (updated) {
        drawer.update(updated, state.redact);
      }
    }
  }

  const bridge = new TeamworkHostBridge({
    onSnapshot: (snapshot) => {
      handleIncomingSnapshot(snapshot);
    },
    onSessions: (sessions) => {
      updateSessionSelect(sessions);
    },
    onPreferences: (prefs: Partial<UserPreferences>) => {
      if (typeof prefs.redact === "boolean") state.redact = prefs.redact;
      if (typeof prefs.demoMode === "boolean") state.demoMode = prefs.demoMode;
      if (prefs.themeOverride) state.themeOverride = prefs.themeOverride;
      if (prefs.selectedRootId !== undefined) {
        state.selectedRootId = prefs.selectedRootId || undefined;
      }
      if (!state.demoMode && playTimer !== null) {
        stopAutoPlay();
      }
      bridge.updateQueryOptions(
        {
          redact: state.redact,
          demoMode: state.demoMode,
          rootConversationId: state.selectedRootId,
        },
        { silent: true },
      );
      syncTheme();
      syncToolbarControls();
      const displaySnap = getDisplayedSnapshot();
      if (displaySnap) {
        renderer.updateSnapshot(displaySnap);
        updateSessionSelect(displaySnap.sessions, displaySnap.activeSession?.rootId);
        updateStatusBadge(displaySnap);
        const selectedId = drawer.getSelectedAgentId();
        if (selectedId) {
          const updated = displaySnap.agents.find((a) => a.id === selectedId) ?? null;
          if (updated) {
            drawer.update(updated, state.redact);
          }
        } else {
          drawer.setRedact(state.redact);
        }
      }
    },
    onHostThemeChange: (theme) => {
      state.hostTheme = theme;
      syncTheme();
    },
    onModeChange: (mode) => {
      modePill.textContent = mode === "host" ? "宿主直连" : "沙盒模式";
      if (mode === "host") {
        // 连接宿主成功后，默认优先展示宿主传入偏好或保持当前状态
        bridge.startPolling(1500);
      }
    },
    onStatusText: (text) => {
      modePill.title = text;
    },
  });

  function stopAutoPlay(): void {
    if (playTimer !== null) {
      window.clearInterval(playTimer);
      playTimer = null;
    }
    state.demoPlaying = false;
    bridge.setLocalDemoPlaying(false);
    syncToolbarControls();
  }

  function startAutoPlay(): void {
    stopAutoPlay();
    state.demoPlaying = true;
    bridge.setLocalDemoPlaying(true);
    syncToolbarControls();
    playTimer = window.setInterval(() => {
      state.demoStep = (state.demoStep + 1) % DEFAULT_DEMO_SCENARIO.steps.length;
      void bridge.controlDemo({ action: "jump", stepIndex: state.demoStep });
    }, 3200);
  }

  // 事件绑定
  canvas.addEventListener("click", (event: MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    const cssX = event.clientX - rect.left;
    const cssY = event.clientY - rect.top;
    renderer.handleCanvasClick(cssX, cssY);
  });

  sessionSelect.addEventListener("change", () => {
    const val = sessionSelect.value || undefined;
    state.selectedRootId = val;
    bridge.updateQueryOptions({ rootConversationId: val }, { fromUser: true });
    void bridge.savePreferences({ selectedRootId: val });
    void bridge.fetchSnapshotOnce("push");
  });

  btnDemoToggle.addEventListener("click", () => {
    if (bridge.getMode() === "sandbox") {
      // 离线打开无真实后端时保持沙盒可用并提示
      state.demoMode = !state.demoMode;
      if (!state.demoMode) {
        stopAutoPlay();
      }
      syncToolbarControls();
      bridge.updateQueryOptions({ demoMode: state.demoMode }, { fromUser: true });
      return;
    }
    state.demoMode = !state.demoMode;
    if (!state.demoMode) {
      stopAutoPlay();
    }
    syncToolbarControls();
    bridge.updateQueryOptions({ demoMode: state.demoMode }, { fromUser: true });
    void bridge.savePreferences({ demoMode: state.demoMode });
    void bridge.fetchSnapshotOnce("push");
  });

  btnRedactToggle.addEventListener("click", () => {
    state.redact = !state.redact;
    syncToolbarControls();
    bridge.updateQueryOptions({ redact: state.redact }, { fromUser: true });
    void bridge.savePreferences({ redact: state.redact });

    const displaySnap = getDisplayedSnapshot();
    if (displaySnap) {
      renderer.updateSnapshot(displaySnap);
      updateSessionSelect(displaySnap.sessions, displaySnap.activeSession?.rootId);
      const selectedId = drawer.getSelectedAgentId();
      if (selectedId) {
        const updated = displaySnap.agents.find((a) => a.id === selectedId) ?? null;
        drawer.update(updated, state.redact);
      } else {
        drawer.setRedact(state.redact);
      }
    }
    if (bridge.getMode() === "host") {
      void bridge.fetchSnapshotOnce("push");
    }
  });

  btnThemeToggle.addEventListener("click", () => {
    const order: ThemeOverride[] = ["auto", "light", "dark"];
    const idx = order.indexOf(state.themeOverride);
    state.themeOverride = order[(idx + 1) % order.length] ?? "auto";
    syncTheme();
    void bridge.savePreferences({ themeOverride: state.themeOverride });
  });

  btnDemoPrev.addEventListener("click", () => {
    stopAutoPlay();
    const total = DEFAULT_DEMO_SCENARIO.steps.length;
    state.demoStep = (state.demoStep - 1 + total) % total;
    bridge.updateQueryOptions({ demoStep: state.demoStep });
    void bridge.controlDemo({ action: "jump", stepIndex: state.demoStep });
  });

  btnDemoNext.addEventListener("click", () => {
    stopAutoPlay();
    const total = DEFAULT_DEMO_SCENARIO.steps.length;
    state.demoStep = (state.demoStep + 1) % total;
    bridge.updateQueryOptions({ demoStep: state.demoStep });
    void bridge.controlDemo({ action: "jump", stepIndex: state.demoStep });
  });

  btnDemoPlay.addEventListener("click", () => {
    if (state.demoPlaying) {
      stopAutoPlay();
    } else {
      startAutoPlay();
    }
  });

  btnDemoWake.addEventListener("click", () => {
    stopAutoPlay();
    const snap = getDisplayedSnapshot();
    const idleAgent = snap?.agents.find((a) => !a.logicalActive);
    if (idleAgent) {
      void bridge.controlDemo({
        action: "trigger_wake",
        agentId: idleAgent.id,
      });
    } else {
      // 若当前没有摸鱼成员，直接跳转到第 6 幕唤醒剧场
      state.demoStep = 5;
      bridge.updateQueryOptions({ demoStep: 5 });
      void bridge.controlDemo({ action: "jump", stepIndex: 5 });
    }
  });

  // 定期校准顶栏工位计数与视觉落座工位同步（例如从 returning 小跑坐下瞬间）
  window.setInterval(() => {
    if (!state.rawSnapshot) {
      return;
    }
    const dbg = renderer.getDebugState();
    if (dbg.renderedDeskCount !== lastBadgeRenderedDesks) {
      updateStatusBadge(getDisplayedSnapshot());
    }
  }, 150);

  // 容器尺寸自适应
  const resizeCanvas = () => {
    const rect = canvasScroll.getBoundingClientRect();
    if (rect.width > 0) {
      renderer.resize(rect.width, rect.height || window.innerHeight - 100);
    }
  };

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => {
      resizeCanvas();
    });
    ro.observe(canvasScroll);
  }
  window.addEventListener("resize", resizeCanvas);

  // 初始化运行
  syncTheme();
  syncToolbarControls();
  resizeCanvas();
  renderer.start();

  void bridge.init({
    rootConversationId: state.selectedRootId,
    redact: state.redact,
    demoMode: state.demoMode,
    demoStep: state.demoStep,
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
} else {
  bootstrap();
}
