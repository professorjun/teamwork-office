export type AgentState =
  | "THINKING"
  | "TOOL_CALLING"
  | "WORKING"
  | "RETURNING"
  | "IDLE"
  | "LOUNGING"
  | "GARDEN_WALKING";

export type LoungeSpot =
  | "coffee_machine"
  | "sofa_cat"
  | "garden_path"
  | "garden_bench";

export type AgentBubbleMode = "work" | "lounge" | "alert";

export interface AgentBubble {
  mode: AgentBubbleMode;
  inText: string;
  toolText: string;
  outText: string;
  loungeText: string;
}

export type ToolTraceStatus = "RUNNING" | "DONE" | "ERROR";

export interface ToolTraceItem {
  id: string;
  name: string;
  argsSummary: string;
  status: ToolTraceStatus;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  error: string | null;
}

export type AgentLogDirection = "IN" | "OUT" | "TOOL" | "ERROR" | "SYSTEM";

export interface AgentLogEntry {
  stepIndex: number;
  timestamp: number;
  direction: AgentLogDirection;
  summary: string;
  detail: string;
  toolName?: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
}

export interface AgentSnapshot {
  id: string;
  parentId: string | null;
  rootId: string;
  role: string;
  typeName: string;
  isRoot: boolean;
  state: AgentState;
  logicalActive: boolean;
  seatedAtDesk: boolean;
  deskIndex: number | null;
  loungeSpot: LoungeSpot | null;
  loungeSlot: number;
  lastWokeAt: number | null;
  model: string | null;
  tokens: TokenUsage;
  lastActiveAt: number;
  bubble: AgentBubble;
  logs: AgentLogEntry[];
  toolTraces: ToolTraceItem[];
}

export interface SessionTreeSummary {
  rootId: string;
  title: string;
  workspaceName: string;
  agentCount: number;
  activeCount: number;
  lastActiveAt: number;
  source: "live" | "demo";
}

export interface DemoMeta {
  scenarioName: string;
  stepIndex: number;
  totalSteps: number;
  playing: boolean;
}

export interface OfficeSnapshot {
  schemaVersion: 1;
  generatedAt: number;
  mode: "live" | "demo";
  redacted: boolean;
  activeSession: SessionTreeSummary | null;
  sessions: SessionTreeSummary[];
  agents: AgentSnapshot[];
  deskCount: number;
  demoMeta?: DemoMeta;
}

export type HookEventName =
  | "SessionStart"
  | "PreInvocation"
  | "PreToolUse"
  | "PostToolUse"
  | "PostInvocation"
  | "Stop";

export interface HookEventRecord {
  id?: string;
  eventName: HookEventName;
  conversationId: string;
  timestamp: number;
  sessionId?: string;
  toolName?: string;
  toolArgsSummary?: string;
  toolSuccess?: boolean;
  fullyIdle?: boolean;
  reason?: string;
  workspacePath?: string;
}

export type TranscriptStepType =
  | "USER_INPUT"
  | "SYSTEM_MESSAGE"
  | "PLANNER_RESPONSE"
  | "GENERIC"
  | "ERROR_MESSAGE";

export interface RawAgentInput {
  id: string;
  parentId: string | null;
  rootId: string;
  role: string;
  typeName: string;
  isRoot: boolean;
  model: string | null;
  tokens: TokenUsage;
  lastActiveAt: number;
  logs: AgentLogEntry[];
  toolTraces: ToolTraceItem[];
  latestHook?: HookEventRecord | null;
  hooks?: HookEventRecord[];
  subagentState?: string | null;
  conversationRunState?: string | null;
  hasRunningTool?: boolean;
  latestStepType?: TranscriptStepType | null;
  latestPlannerHasToolCalls?: boolean;
  waitingForSubagent?: boolean;
  waitingSince?: number | null;
  hasNewActivitySignal?: boolean;
  recentActivityAt?: number;
  latestInText?: string;
  latestToolText?: string;
  latestOutText?: string;
}

export interface StateMachineThresholds {
  idleThresholdMs: number;
  minWorkDisplayMs: number;
  waitSubagentIdleMs: number;
}

export interface PreviousAgentState {
  state: AgentState;
  lastActiveAt: number;
  lastWokeAt: number | null;
  loungeSpot: LoungeSpot | null;
}

export interface ReconcileAgentsResult {
  agents: AgentSnapshot[];
  deskCount: number;
  nextStates: Map<string, PreviousAgentState>;
}

export type ThemeOverride = "auto" | "light" | "dark";

export interface UserPreferences {
  redact: boolean;
  demoMode: boolean;
  selectedRootId?: string;
  themeOverride: ThemeOverride;
}

export type DemoControlAction = "reset" | "step" | "jump" | "trigger_wake";

export interface DemoControlRequest {
  action: DemoControlAction;
  stepIndex?: number;
  agentId?: string;
}
