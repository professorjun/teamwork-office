import type {
  AgentBubble,
  AgentSnapshot,
  AgentState,
  HookEventRecord,
  LoungeSpot,
  PreviousAgentState,
  RawAgentInput,
  ReconcileAgentsResult,
  StateMachineThresholds,
} from "./types.ts";

export const DEFAULT_STATE_MACHINE_THRESHOLDS: StateMachineThresholds = {
  idleThresholdMs: 15_000,
  minWorkDisplayMs: 2_000,
  waitSubagentIdleMs: 1_500,
} as const;

export const LOUNGE_SPOTS: readonly LoungeSpot[] = [
  "coffee_machine",
  "sofa_cat",
  "garden_path",
  "garden_bench",
] as const;

const LOUNGE_BUBBLE_TEXTS: Record<LoungeSpot, string> = {
  coffee_machine: "茶水间现磨咖啡中，补充脑力 ☕",
  sofa_cat: "窝在沙发上撸橘猫摸鱼中 🐱",
  garden_path: "推门去花园林荫道散步遛弯 🌿",
  garden_bench: "在花园长椅上吹风发呆休息 🪑",
} as const;

export function isLogicalActiveState(state: AgentState): boolean {
  return (
    state === "THINKING" ||
    state === "TOOL_CALLING" ||
    state === "WORKING" ||
    state === "RETURNING"
  );
}

export function isSeatedState(state: AgentState): boolean {
  return (
    state === "THINKING" ||
    state === "TOOL_CALLING" ||
    state === "WORKING"
  );
}

export function isIdleState(state: AgentState): boolean {
  return (
    state === "IDLE" ||
    state === "LOUNGING" ||
    state === "GARDEN_WALKING"
  );
}

/**
 * 基于 agentId 的 FNV-1a 确定性映射，避免每轮轮询点位乱跳。
 */
export function assignLoungeSpot(agentId: string): LoungeSpot {
  let hash = 2166136261;
  for (let i = 0; i < agentId.length; i += 1) {
    hash ^= agentId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % LOUNGE_SPOTS.length;
  return LOUNGE_SPOTS[index] ?? "coffee_machine";
}

export function loungeSpotToState(
  spot: LoungeSpot | null,
): "IDLE" | "LOUNGING" | "GARDEN_WALKING" {
  if (spot === "coffee_machine" || spot === "sofa_cat") {
    return "LOUNGING";
  }
  if (spot === "garden_path" || spot === "garden_bench") {
    return "GARDEN_WALKING";
  }
  return "IDLE";
}

export function truncateBubbleText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  if (maxLength <= 1) {
    return normalized.slice(0, maxLength);
  }
  return `${normalized.slice(0, maxLength - 1)}…`;
}

export function buildAgentBubble(
  input: RawAgentInput,
  state: AgentState,
  loungeSpot: LoungeSpot | null,
  justWoke = false,
): AgentBubble {
  let inSource = input.latestInText ?? "";
  let toolSource = input.latestToolText ?? "";
  let outSource = input.latestOutText ?? "";

  if (!inSource) {
    for (let i = input.logs.length - 1; i >= 0; i -= 1) {
      const entry = input.logs[i];
      if (entry && (entry.direction === "IN" || entry.direction === "SYSTEM")) {
        inSource = entry.summary || entry.detail;
        break;
      }
    }
  }

  if (!toolSource) {
    const running = input.toolTraces.find((t) => t.status === "RUNNING");
    const latestTrace =
      running ?? input.toolTraces[input.toolTraces.length - 1];
    if (latestTrace) {
      toolSource = latestTrace.argsSummary
        ? `${latestTrace.name}: ${latestTrace.argsSummary}`
        : latestTrace.name;
    } else if (input.latestHook?.toolName) {
      toolSource = input.latestHook.toolArgsSummary
        ? `${input.latestHook.toolName}: ${input.latestHook.toolArgsSummary}`
        : input.latestHook.toolName;
    }
  }

  if (!outSource) {
    for (let i = input.logs.length - 1; i >= 0; i -= 1) {
      const entry = input.logs[i];
      if (entry && (entry.direction === "OUT" || entry.direction === "ERROR")) {
        outSource = entry.summary || entry.detail;
        break;
      }
    }
  }

  if (!inSource) {
    inSource = "等待任务指令";
  }
  if (!outSource) {
    if (state === "THINKING") {
      outSource = "正在分析上下文与推理中…";
    } else if (state === "TOOL_CALLING") {
      outSource = "执行工具调用并收集结果…";
    } else if (state === "WORKING") {
      outSource = "整理输出与推进任务中…";
    } else {
      outSource = "当前阶段已暂停等待";
    }
  }

  const idle = isIdleState(state);
  const mode = justWoke || state === "RETURNING"
    ? "alert"
    : idle
      ? "lounge"
      : "work";

  const loungeText = justWoke || state === "RETURNING"
    ? "收到新活动！小跑回工位"
    : idle
      ? loungeSpot
        ? LOUNGE_BUBBLE_TEXTS[loungeSpot]
        : "离开工位休息中…"
      : "";

  return {
    mode,
    inText: truncateBubbleText(inSource, 48),
    toolText: truncateBubbleText(toolSource, 36),
    outText: truncateBubbleText(outSource, 48),
    loungeText,
  };
}

interface HookAnalysis {
  latestHook: HookEventRecord | null;
  latestStopHook: HookEventRecord | null;
  latestActiveHookTs: number;
  latestPostInvocationTs: number;
  isPreToolActive: boolean;
  isPreInvocationActive: boolean;
}

function analyzeHooks(input: RawAgentInput): HookAnalysis {
  const hooks: HookEventRecord[] = [];
  if (input.hooks && input.hooks.length > 0) {
    hooks.push(...input.hooks);
  }
  if (input.latestHook) {
    hooks.push(input.latestHook);
  }

  if (hooks.length === 0) {
    return {
      latestHook: null,
      latestStopHook: null,
      latestActiveHookTs: 0,
      latestPostInvocationTs: 0,
      isPreToolActive: false,
      isPreInvocationActive: false,
    };
  }

  let latestHook: HookEventRecord | null = null;
  let latestStopHook: HookEventRecord | null = null;
  let latestActiveHookTs = 0;
  let latestPreToolTs = 0;
  let latestPostToolTs = 0;
  let latestPreInvocationTs = 0;
  let latestPostInvocationTs = 0;

  for (const h of hooks) {
    if (!latestHook || h.timestamp >= latestHook.timestamp) {
      latestHook = h;
    }
    if (h.eventName === "Stop") {
      if (!latestStopHook || h.timestamp >= latestStopHook.timestamp) {
        latestStopHook = h;
      }
    } else {
      if (h.timestamp > latestActiveHookTs) {
        latestActiveHookTs = h.timestamp;
      }
      if (h.eventName === "PreToolUse" && h.timestamp > latestPreToolTs) {
        latestPreToolTs = h.timestamp;
      } else if (h.eventName === "PostToolUse" && h.timestamp > latestPostToolTs) {
        latestPostToolTs = h.timestamp;
      } else if (
        h.eventName === "PreInvocation" &&
        h.timestamp > latestPreInvocationTs
      ) {
        latestPreInvocationTs = h.timestamp;
      } else if (
        h.eventName === "PostInvocation" &&
        h.timestamp > latestPostInvocationTs
      ) {
        latestPostInvocationTs = h.timestamp;
      }
    }
  }

  const stopTs = latestStopHook?.timestamp ?? 0;
  const isPreToolActive =
    latestPreToolTs > 0 &&
    latestPreToolTs >= latestPostToolTs &&
    latestPreToolTs > stopTs;
  const isPreInvocationActive =
    latestPreInvocationTs > 0 &&
    latestPreInvocationTs >= latestPostInvocationTs &&
    latestPreInvocationTs > stopTs;

  return {
    latestHook,
    latestStopHook,
    latestActiveHookTs,
    latestPostInvocationTs,
    isPreToolActive,
    isPreInvocationActive,
  };
}

function readPreviousState(
  previousStates:
    | ReadonlyMap<string, PreviousAgentState>
    | Readonly<Record<string, PreviousAgentState>>
    | null
    | undefined,
  id: string,
): PreviousAgentState | undefined {
  if (!previousStates) {
    return undefined;
  }
  if (previousStates instanceof Map) {
    return previousStates.get(id);
  }
  const record = previousStates as Readonly<Record<string, PreviousAgentState>>;
  return record[id];
}

function resolveSingleAgentLogicalState(
  input: RawAgentInput,
  nowMs: number,
  thresholds: StateMachineThresholds,
): {
  state: AgentState;
  loungeSpot: LoungeSpot | null;
} {
  const hookInfo = analyzeHooks(input);
  const effectiveActiveAt = Math.max(
    input.lastActiveAt ?? 0,
    input.recentActivityAt ?? 0,
    hookInfo.latestActiveHookTs,
  );

  const hasRunningTrace = input.toolTraces.some((t) => t.status === "RUNNING");
  const hasRunningTool =
    Boolean(input.hasRunningTool) || hasRunningTrace || hookInfo.isPreToolActive;

  const isPreInvocationActive = hookInfo.isPreInvocationActive;

  // a. Hook 收到 Stop 事件（fullyIdle !== false，且其时间戳 >= 最近活跃时间戳）
  if (
    hookInfo.latestStopHook &&
    hookInfo.latestStopHook.fullyIdle !== false &&
    hookInfo.latestStopHook.timestamp >= effectiveActiveAt &&
    !hasRunningTool &&
    !isPreInvocationActive
  ) {
    const spot = assignLoungeSpot(input.id);
    return { state: loungeSpotToState(spot), loungeSpot: spot };
  }

  // b. subagent 状态为 SUBAGENT_STATE_KILLED 或 ConversationService.runState === "RUN_STATE_IDLE"
  const isKilledSubagent = input.subagentState === "SUBAGENT_STATE_KILLED";
  const isConversationIdle = input.conversationRunState === "RUN_STATE_IDLE";
  if (
    (isKilledSubagent || isConversationIdle) &&
    !hasRunningTool &&
    !isPreInvocationActive
  ) {
    if (
      isKilledSubagent ||
      nowMs - effectiveActiveAt >= thresholds.minWorkDisplayMs
    ) {
      const spot = assignLoungeSpot(input.id);
      return { state: loungeSpotToState(spot), loungeSpot: spot };
    }
  }

  // c. 派活等待即转空闲：invoke_subagent / send_message 返回后经过极短防抖 waitSubagentIdleMs (1500ms)
  if (
    input.waitingForSubagent === true &&
    !hasRunningTool &&
    !isPreInvocationActive
  ) {
    const waitAnchor =
      input.waitingSince ??
      Math.max(hookInfo.latestPostInvocationTs, effectiveActiveAt);
    if (nowMs - waitAnchor >= thresholds.waitSubagentIdleMs) {
      const spot = assignLoungeSpot(input.id);
      return { state: loungeSpotToState(spot), loungeSpot: spot };
    }
  }

  // d. 最新 PLANNER_RESPONSE 无 tool_calls 且无进行中工具，或距 lastActiveAt >= idleThresholdMs
  const idleTimedOut = nowMs - effectiveActiveAt >= thresholds.idleThresholdMs;
  const plannerFinishedWithoutTools =
    input.latestStepType === "PLANNER_RESPONSE" &&
    input.latestPlannerHasToolCalls === false;

  if (
    (idleTimedOut || plannerFinishedWithoutTools) &&
    !hasRunningTool &&
    !isPreInvocationActive
  ) {
    const spot = assignLoungeSpot(input.id);
    return { state: loungeSpotToState(spot), loungeSpot: spot };
  }

  // 活跃态具体细分：TOOL_CALLING -> THINKING -> WORKING
  if (hasRunningTool) {
    return { state: "TOOL_CALLING", loungeSpot: null };
  }

  if (
    isPreInvocationActive ||
    input.latestStepType === "USER_INPUT" ||
    input.latestStepType === "SYSTEM_MESSAGE"
  ) {
    return { state: "THINKING", loungeSpot: null };
  }

  return { state: "WORKING", loungeSpot: null };
}

function compareStableAgentOrder(a: RawAgentInput, b: RawAgentInput): number {
  if (a.isRoot !== b.isRoot) {
    return a.isRoot ? -1 : 1;
  }
  return a.id.localeCompare(b.id);
}

/**
 * 协调一组智能体的动态状态机：
 * 1. 判定逻辑状态（THINKING / TOOL_CALLING / WORKING / LOUNGING / GARDEN_WALKING / IDLE）
 * 2. 识别从休闲态到活跃态的唤醒跃迁，记录 lastWokeAt = nowMs
 * 3. 严格执行服务端无空桌压缩：仅 seatedAtDesk === true 分配连续 deskIndex (0..k-1)，deskCount = k
 * 4. 为同一 LoungeSpot 内的空闲智能体分配递增防重叠 loungeSlot (0, 1, 2...)
 */
export function reconcileAgentStates(
  inputs: readonly RawAgentInput[],
  previousStates?:
    | ReadonlyMap<string, PreviousAgentState>
    | Readonly<Record<string, PreviousAgentState>>
    | null,
  nowMs = Date.now(),
  thresholdsOverride?: Partial<StateMachineThresholds>,
): ReconcileAgentsResult {
  const thresholds: StateMachineThresholds = {
    ...DEFAULT_STATE_MACHINE_THRESHOLDS,
    ...thresholdsOverride,
  };

  const orderedInputs = [...inputs].sort(compareStableAgentOrder);
  const nextStates = new Map<string, PreviousAgentState>();
  const spotSlotCounter = new Map<LoungeSpot, number>();
  const agents: AgentSnapshot[] = [];
  let nextDeskIndex = 0;

  for (const input of orderedInputs) {
    const prev = readPreviousState(previousStates, input.id);
    const { state, loungeSpot } = resolveSingleAgentLogicalState(
      input,
      nowMs,
      thresholds,
    );

    const logicalActive = isLogicalActiveState(state);
    const seatedAtDesk = isSeatedState(state);

    let lastWokeAt = prev?.lastWokeAt ?? null;
    let justWoke = false;
    if (logicalActive && prev && isIdleState(prev.state)) {
      lastWokeAt = nowMs;
      justWoke = true;
    }

    let deskIndex: number | null = null;
    if (seatedAtDesk) {
      deskIndex = nextDeskIndex;
      nextDeskIndex += 1;
    }

    let loungeSlot = 0;
    if (!seatedAtDesk && loungeSpot !== null) {
      const currentCount = spotSlotCounter.get(loungeSpot) ?? 0;
      loungeSlot = currentCount;
      spotSlotCounter.set(loungeSpot, currentCount + 1);
    }

    const bubble = buildAgentBubble(input, state, loungeSpot, justWoke);

    agents.push({
      id: input.id,
      parentId: input.parentId,
      rootId: input.rootId,
      role: input.role,
      typeName: input.typeName,
      isRoot: input.isRoot,
      state,
      logicalActive,
      seatedAtDesk,
      deskIndex,
      loungeSpot,
      loungeSlot,
      lastWokeAt,
      model: input.model,
      tokens: { ...input.tokens },
      lastActiveAt: input.lastActiveAt,
      bubble,
      logs: [...input.logs],
      toolTraces: [...input.toolTraces],
    });

    nextStates.set(input.id, {
      state,
      lastActiveAt: input.lastActiveAt,
      lastWokeAt,
      loungeSpot,
    });
  }

  return {
    agents,
    deskCount: nextDeskIndex,
    nextStates,
  };
}
