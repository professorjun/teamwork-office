import { redactSnapshot } from "./redactor.ts";
import {
  assignLoungeSpot,
  isIdleState,
  isLogicalActiveState,
  isSeatedState,
  loungeSpotToState,
} from "./state-machine.ts";
import type {
  AgentSnapshot,
  LoungeSpot,
  OfficeSnapshot,
  SessionTreeSummary,
} from "./types.ts";

export interface DemoScenarioStep {
  stepIndex: number;
  title: string;
  description: string;
  agents: readonly AgentSnapshot[];
}

export interface DemoScenario {
  id: string;
  name: string;
  rootId: string;
  workspacePath: string;
  steps: readonly DemoScenarioStep[];
}

export interface DemoSnapshotOptions {
  redact?: boolean;
  playing?: boolean;
  nowMs?: number;
  wakeAgentId?: string;
}

const DEMO_ROOT_ID = "demo-root-orchestrator";
const DEMO_ARCHITECT_ID = "demo-sub-architect";
const DEMO_PIXEL_ID = "demo-sub-pixel";
const DEMO_TESTER_ID = "demo-sub-tester";
const DEMO_WORKSPACE_PATH = "d:\\Google Antigravity\\ai-office-share";
const DEMO_TEST_SECRET = "sk-demo-1234567890abcdef123456";
const DEMO_BASE_TIME = 1765180800000;

function cloneAgent(agent: AgentSnapshot): AgentSnapshot {
  return {
    ...agent,
    tokens: { ...agent.tokens },
    bubble: { ...agent.bubble },
    logs: agent.logs.map((entry) => ({ ...entry })),
    toolTraces: agent.toolTraces.map((trace) => ({ ...trace })),
  };
}

function normalizeDemoAgents(rawAgents: readonly AgentSnapshot[]): {
  agents: AgentSnapshot[];
  deskCount: number;
} {
  const agents = rawAgents.map(cloneAgent);
  const spotCounters = new Map<LoungeSpot, number>();
  let nextDesk = 0;

  for (const agent of agents) {
    const seated = isSeatedState(agent.state);
    agent.logicalActive = isLogicalActiveState(agent.state);
    agent.seatedAtDesk = seated;
    if (seated) {
      agent.deskIndex = nextDesk;
      nextDesk += 1;
      agent.loungeSpot = null;
      agent.loungeSlot = 0;
    } else {
      agent.deskIndex = null;
      const spot = agent.loungeSpot ?? assignLoungeSpot(agent.id);
      agent.loungeSpot = spot;
      const slot = spotCounters.get(spot) ?? 0;
      agent.loungeSlot = slot;
      spotCounters.set(spot, slot + 1);
    }
  }

  return {
    agents,
    deskCount: nextDesk,
  };
}

function makeRootAgent(
  overrides: Partial<AgentSnapshot> & Pick<AgentSnapshot, "state" | "bubble">,
): AgentSnapshot {
  return {
    id: DEMO_ROOT_ID,
    parentId: null,
    rootId: DEMO_ROOT_ID,
    role: "主控 Agent",
    typeName: "orchestrator",
    isRoot: true,
    logicalActive: true,
    seatedAtDesk: true,
    deskIndex: 0,
    loungeSpot: null,
    loungeSlot: 0,
    lastWokeAt: null,
    model: "gemini-2.5-pro",
    tokens: { input: 2480, output: 860, cacheRead: 1200 },
    lastActiveAt: DEMO_BASE_TIME,
    logs: [
      {
        stepIndex: 0,
        timestamp: DEMO_BASE_TIME - 4000,
        direction: "IN",
        summary: `在 ${DEMO_WORKSPACE_PATH} 启动多智能体协同`,
        detail: `工作区路径 ${DEMO_WORKSPACE_PATH}，测试凭证 ${DEMO_TEST_SECRET}，请协调架构、像素与测试角色推进开发。`,
      },
      {
        stepIndex: 1,
        timestamp: DEMO_BASE_TIME - 1500,
        direction: "OUT",
        summary: "已解析目标架构并规划 3 个并行子任务",
        detail: `已确认工作区 ${DEMO_WORKSPACE_PATH} 结构，准备派发子代理。`,
      },
    ],
    toolTraces: [
      {
        id: "trace-root-1",
        name: "list_dir",
        argsSummary: DEMO_WORKSPACE_PATH,
        status: "DONE",
        startedAt: DEMO_BASE_TIME - 3500,
        finishedAt: DEMO_BASE_TIME - 2800,
        durationMs: 700,
        error: null,
      },
    ],
    ...overrides,
  };
}

function makeArchitectAgent(
  overrides: Partial<AgentSnapshot> & Pick<AgentSnapshot, "state" | "bubble">,
): AgentSnapshot {
  return {
    id: DEMO_ARCHITECT_ID,
    parentId: DEMO_ROOT_ID,
    rootId: DEMO_ROOT_ID,
    role: "架构师",
    typeName: "teamwork_architect",
    isRoot: false,
    logicalActive: true,
    seatedAtDesk: true,
    deskIndex: 1,
    loungeSpot: null,
    loungeSlot: 0,
    lastWokeAt: null,
    model: "gemini-2.5-pro",
    tokens: { input: 1920, output: 740, cacheRead: 640 },
    lastActiveAt: DEMO_BASE_TIME + 1000,
    logs: [
      {
        stepIndex: 0,
        timestamp: DEMO_BASE_TIME + 200,
        direction: "SYSTEM",
        summary: "承接共享契约与状态机边界设计",
        detail: "定义 AgentSnapshot、Privacy Redactor 与动态工位压缩不变式。",
      },
      {
        stepIndex: 1,
        timestamp: DEMO_BASE_TIME + 900,
        direction: "OUT",
        summary: "输出模块边界与类型契约草案",
        detail: "已完成 src/shared/types.ts 与状态机防重叠策略设计。",
      },
    ],
    toolTraces: [
      {
        id: "trace-arch-1",
        name: "read_file",
        argsSummary: `${DEMO_WORKSPACE_PATH}\\SPEC.md`,
        status: "DONE",
        startedAt: DEMO_BASE_TIME + 300,
        finishedAt: DEMO_BASE_TIME + 850,
        durationMs: 550,
        error: null,
      },
    ],
    ...overrides,
  };
}

function makePixelAgent(
  overrides: Partial<AgentSnapshot> & Pick<AgentSnapshot, "state" | "bubble">,
): AgentSnapshot {
  return {
    id: DEMO_PIXEL_ID,
    parentId: DEMO_ROOT_ID,
    rootId: DEMO_ROOT_ID,
    role: "前端像素师",
    typeName: "teamwork_pixel_artist",
    isRoot: false,
    logicalActive: true,
    seatedAtDesk: true,
    deskIndex: 2,
    loungeSpot: null,
    loungeSlot: 0,
    lastWokeAt: null,
    model: "gemini-2.5-flash",
    tokens: { input: 1650, output: 910, cacheRead: 420 },
    lastActiveAt: DEMO_BASE_TIME + 1200,
    logs: [
      {
        stepIndex: 0,
        timestamp: DEMO_BASE_TIME + 350,
        direction: "SYSTEM",
        summary: "绘制开罗风办公区、茶水间与推拉门花园",
        detail: "渲染昼夜双主题像素精灵、橘猫咖啡机与气泡层。",
      },
      {
        stepIndex: 1,
        timestamp: DEMO_BASE_TIME + 1100,
        direction: "TOOL",
        summary: "调试像素工位坐标与气泡遮挡层级",
        detail: "验证 renderedDeskCount === seatedVisualAgents.length。",
        toolName: "canvas_preview",
      },
    ],
    toolTraces: [
      {
        id: "trace-pixel-1",
        name: "write_file",
        argsSummary: "src/ui/office-renderer.ts",
        status: "RUNNING",
        startedAt: DEMO_BASE_TIME + 600,
        finishedAt: null,
        durationMs: null,
        error: null,
      },
    ],
    ...overrides,
  };
}

function makeTesterAgent(
  overrides: Partial<AgentSnapshot> & Pick<AgentSnapshot, "state" | "bubble">,
): AgentSnapshot {
  return {
    id: DEMO_TESTER_ID,
    parentId: DEMO_ROOT_ID,
    rootId: DEMO_ROOT_ID,
    role: "测试工程师",
    typeName: "teamwork_tester",
    isRoot: false,
    logicalActive: true,
    seatedAtDesk: true,
    deskIndex: 3,
    loungeSpot: null,
    loungeSlot: 0,
    lastWokeAt: null,
    model: "gemini-2.5-flash",
    tokens: { input: 1480, output: 620, cacheRead: 300 },
    lastActiveAt: DEMO_BASE_TIME + 1300,
    logs: [
      {
        stepIndex: 0,
        timestamp: DEMO_BASE_TIME + 450,
        direction: "SYSTEM",
        summary: "构造脱敏边界与状态机并发夹具",
        detail: "校验 Windows 路径后接中文参数不吞噬及 0 空桌不变式。",
      },
      {
        stepIndex: 1,
        timestamp: DEMO_BASE_TIME + 1250,
        direction: "TOOL",
        summary: "执行 node --test 自动化套件",
        detail: "运行 tests/m1-*.test.ts 校验全部边界用例。",
        toolName: "run_command",
      },
    ],
    toolTraces: [
      {
        id: "trace-test-1",
        name: "run_command",
        argsSummary: "node --test tests/m1-*.test.ts",
        status: "RUNNING",
        startedAt: DEMO_BASE_TIME + 750,
        finishedAt: null,
        durationMs: null,
        error: null,
      },
    ],
    ...overrides,
  };
}

const STEP_1_AGENTS = normalizeDemoAgents([
  makeRootAgent({
    state: "THINKING",
    bubble: {
      mode: "work",
      inText: `检查 ${DEMO_WORKSPACE_PATH}`,
      toolText: `凭证 ${DEMO_TEST_SECRET}`,
      outText: "正在拆解多智能体协作任务并分配角色…",
      loungeText: "",
    },
  }),
]).agents;

const STEP_2_AGENTS = normalizeDemoAgents([
  makeRootAgent({
    state: "WORKING",
    lastActiveAt: DEMO_BASE_TIME + 2000,
    bubble: {
      mode: "work",
      inText: `协调 ${DEMO_WORKSPACE_PATH} 开发`,
      toolText: "invoke_subagent ×3",
      outText: "已并行拉起架构师、前端像素师与测试工程师",
      loungeText: "",
    },
  }),
  makeArchitectAgent({
    state: "THINKING",
    lastActiveAt: DEMO_BASE_TIME + 2200,
    bubble: {
      mode: "work",
      inText: "梳理 M1 共享契约与状态机规则",
      toolText: "read_file: SPEC.md",
      outText: "正在推演防吞噬脱敏与工位压缩规则…",
      loungeText: "",
    },
  }),
  makePixelAgent({
    state: "TOOL_CALLING",
    lastActiveAt: DEMO_BASE_TIME + 2400,
    bubble: {
      mode: "work",
      inText: "绘制开罗风双主题像素办公室",
      toolText: "write_file: office-renderer.ts",
      outText: "正在构建茶水间、推拉门与室外林荫道…",
      loungeText: "",
    },
  }),
  makeTesterAgent({
    state: "TOOL_CALLING",
    lastActiveAt: DEMO_BASE_TIME + 2500,
    bubble: {
      mode: "work",
      inText: "构造脱敏与状态机边界单测",
      toolText: "run_command: node --test",
      outText: "正在验证路径防吞噬与工位 0 空桌不变式…",
      loungeText: "",
    },
  }),
]).agents;

const STEP_3_AGENTS = normalizeDemoAgents([
  makeRootAgent({
    state: "WORKING",
    lastActiveAt: DEMO_BASE_TIME + 4000,
    bubble: {
      mode: "work",
      inText: "汇总架构设计，跟进前端与测试进度",
      toolText: "read_resource: status",
      outText: "架构设计完成，工位自动由 4 桌压缩为 3 桌",
      loungeText: "",
    },
  }),
  makeArchitectAgent({
    state: "LOUNGING",
    loungeSpot: "coffee_machine",
    lastActiveAt: DEMO_BASE_TIME + 3000,
    bubble: {
      mode: "lounge",
      inText: "承接共享契约与状态机边界设计",
      toolText: "Stop",
      outText: "设计任务已完成，离开工位去茶水间休息",
      loungeText: "架构稿搞定！来茶水间冲杯手冲咖啡 ☕",
    },
  }),
  makePixelAgent({
    state: "TOOL_CALLING",
    lastActiveAt: DEMO_BASE_TIME + 4200,
    bubble: {
      mode: "work",
      inText: "绘制开罗风双主题像素办公室",
      toolText: "write_file: pixel-sprites.ts",
      outText: "补充橘猫咖啡机与深夜萤火虫像素帧…",
      loungeText: "",
    },
  }),
  makeTesterAgent({
    state: "TOOL_CALLING",
    lastActiveAt: DEMO_BASE_TIME + 4300,
    bubble: {
      mode: "work",
      inText: "验证沙盒剧本与并发 Hook 落盘",
      toolText: "run_command: node --test",
      outText: "18/18 断言通过，继续运行集成用例…",
      loungeText: "",
    },
  }),
]).agents;

const STEP_4_AGENTS = normalizeDemoAgents([
  makeRootAgent({
    state: "WORKING",
    lastActiveAt: DEMO_BASE_TIME + 6000,
    bubble: {
      mode: "work",
      inText: "等待像素资源导入，同步测试验收",
      toolText: "send_message: tester",
      outText: "前端像素师暂离散步，当前仅保留 2 个工位",
      loungeText: "",
    },
  }),
  makeArchitectAgent({
    state: "LOUNGING",
    loungeSpot: "coffee_machine",
    lastActiveAt: DEMO_BASE_TIME + 3000,
    bubble: {
      mode: "lounge",
      inText: "承接共享契约与状态机边界设计",
      toolText: "Stop",
      outText: "茶水间待命，随时响应变更评审",
      loungeText: "咖啡香气满满，待命中 ☕",
    },
  }),
  makePixelAgent({
    state: "GARDEN_WALKING",
    loungeSpot: "garden_path",
    lastActiveAt: DEMO_BASE_TIME + 5000,
    toolTraces: [
      {
        id: "trace-pixel-1",
        name: "write_file",
        argsSummary: "src/ui/office-renderer.ts",
        status: "DONE",
        startedAt: DEMO_BASE_TIME + 600,
        finishedAt: DEMO_BASE_TIME + 4800,
        durationMs: 4200,
        error: null,
      },
    ],
    bubble: {
      mode: "lounge",
      inText: "等待宿主主题素材加载",
      toolText: "",
      outText: "推开玻璃推拉门到室外花园散步换脑",
      loungeText: "推门出去晒太阳，沿着林荫道遛个弯 🌿",
    },
  }),
  makeTesterAgent({
    state: "TOOL_CALLING",
    lastActiveAt: DEMO_BASE_TIME + 6200,
    bubble: {
      mode: "work",
      inText: "执行沙盒回归与脱敏专项校验",
      toolText: "run_command: test:sandbox",
      outText: "沙盒脚本校验进度 90%…",
      loungeText: "",
    },
  }),
]).agents;

const STEP_5_AGENTS = normalizeDemoAgents([
  makeRootAgent({
    state: "LOUNGING",
    loungeSpot: "sofa_cat",
    lastActiveAt: DEMO_BASE_TIME + 7500,
    bubble: {
      mode: "lounge",
      inText: "全部子任务派发完毕，进入等待态",
      toolText: "send_message",
      outText: "主控暂离工位，办公区 0 空桌全员摸鱼",
      loungeText: "全员任务收尾，窝在沙发撸会儿橘猫 🐱",
    },
  }),
  makeArchitectAgent({
    state: "LOUNGING",
    loungeSpot: "coffee_machine",
    lastActiveAt: DEMO_BASE_TIME + 3000,
    bubble: {
      mode: "lounge",
      inText: "设计任务已完成",
      toolText: "Stop",
      outText: "茶水间咖啡角休息中",
      loungeText: "第二杯美式续命中 ☕",
    },
  }),
  makePixelAgent({
    state: "GARDEN_WALKING",
    loungeSpot: "garden_path",
    lastActiveAt: DEMO_BASE_TIME + 5000,
    toolTraces: [
      {
        id: "trace-pixel-1",
        name: "write_file",
        argsSummary: "src/ui/office-renderer.ts",
        status: "DONE",
        startedAt: DEMO_BASE_TIME + 600,
        finishedAt: DEMO_BASE_TIME + 4800,
        durationMs: 4200,
        error: null,
      },
    ],
    bubble: {
      mode: "lounge",
      inText: "等待新一轮像素微调指令",
      toolText: "",
      outText: "花园林荫道散步中",
      loungeText: "看看花园绿植找找配色灵感 🌿",
    },
  }),
  makeTesterAgent({
    state: "GARDEN_WALKING",
    loungeSpot: "garden_bench",
    lastActiveAt: DEMO_BASE_TIME + 8000,
    toolTraces: [
      {
        id: "trace-test-1",
        name: "run_command",
        argsSummary: "node --test tests/m1-*.test.ts",
        status: "DONE",
        startedAt: DEMO_BASE_TIME + 750,
        finishedAt: DEMO_BASE_TIME + 7800,
        durationMs: 7050,
        error: null,
      },
    ],
    bubble: {
      mode: "lounge",
      inText: "沙盒自动化测试全部通过",
      toolText: "Stop",
      outText: "收工去花园长椅小憩一会儿",
      loungeText: "测试全绿！去花园长椅吹吹风 🪑",
    },
  }),
]).agents;

const STEP_6_AGENTS = normalizeDemoAgents([
  makeRootAgent({
    state: "LOUNGING",
    loungeSpot: "sofa_cat",
    lastActiveAt: DEMO_BASE_TIME + 7500,
    bubble: {
      mode: "lounge",
      inText: "观测子代理响应新需求",
      toolText: "",
      outText: "继续在茶水间沙发待命",
      loungeText: "橘猫呼噜声真解压 🐱",
    },
  }),
  makeArchitectAgent({
    state: "THINKING",
    lastWokeAt: DEMO_BASE_TIME + 10000,
    lastActiveAt: DEMO_BASE_TIME + 10000,
    logs: [
      {
        stepIndex: 0,
        timestamp: DEMO_BASE_TIME + 200,
        direction: "SYSTEM",
        summary: "承接共享契约与状态机边界设计",
        detail: "定义 AgentSnapshot、Privacy Redactor 与动态工位压缩不变式。",
      },
      {
        stepIndex: 2,
        timestamp: DEMO_BASE_TIME + 10000,
        direction: "IN",
        summary: "收到新消息：补充暗夜主题配色评审",
        detail: `请在 ${DEMO_WORKSPACE_PATH} 中补齐暗色主题适配契约。`,
      },
    ],
    bubble: {
      mode: "alert",
      inText: "新消息：补充暗夜主题配色评审",
      toolText: "PreInvocation",
      outText: "！收到唤醒通知，小跑回工位开始推理",
      loungeText: "收到新活动！小跑回工位",
    },
  }),
  makePixelAgent({
    state: "WORKING",
    lastWokeAt: DEMO_BASE_TIME + 10000,
    lastActiveAt: DEMO_BASE_TIME + 10000,
    logs: [
      {
        stepIndex: 0,
        timestamp: DEMO_BASE_TIME + 350,
        direction: "SYSTEM",
        summary: "绘制开罗风办公区、茶水间与推拉门花园",
        detail: "渲染昼夜双主题像素精灵、橘猫咖啡机与气泡层。",
      },
      {
        stepIndex: 2,
        timestamp: DEMO_BASE_TIME + 10000,
        direction: "IN",
        summary: "收到唤醒指令：推门返工绘制暗夜荧光灯",
        detail: "穿过玻璃推拉门跑回工位，瞬间展开第 2 张工位！",
      },
    ],
    toolTraces: [
      {
        id: "trace-pixel-2",
        name: "write_file",
        argsSummary: "src/ui/pixel-sprites.ts",
        status: "RUNNING",
        startedAt: DEMO_BASE_TIME + 10000,
        finishedAt: null,
        durationMs: null,
        error: null,
      },
    ],
    bubble: {
      mode: "alert",
      inText: "唤醒：绘制暗夜加班萤火虫与台灯",
      toolText: "write_file: pixel-sprites.ts",
      outText: "！推开推拉门跑回工位，展开 2 号桌敲键盘",
      loungeText: "收到新活动！小跑回工位",
    },
  }),
  makeTesterAgent({
    state: "GARDEN_WALKING",
    loungeSpot: "garden_bench",
    lastActiveAt: DEMO_BASE_TIME + 8000,
    toolTraces: [
      {
        id: "trace-test-1",
        name: "run_command",
        argsSummary: "node --test tests/m1-*.test.ts",
        status: "DONE",
        startedAt: DEMO_BASE_TIME + 750,
        finishedAt: DEMO_BASE_TIME + 7800,
        durationMs: 7050,
        error: null,
      },
    ],
    bubble: {
      mode: "lounge",
      inText: "等待暗夜主题开发完成后再回归",
      toolText: "Stop",
      outText: "继续在花园长椅小憩",
      loungeText: "先在花园晒太阳，待会儿再跑回归 🪑",
    },
  }),
]).agents;

export const DEFAULT_DEMO_SCENARIO: DemoScenario = {
  id: "teamwork-office-default-demo",
  name: "Teamwork 多智能体协同与摸鱼散步演示",
  rootId: DEMO_ROOT_ID,
  workspacePath: DEMO_WORKSPACE_PATH,
  steps: [
    {
      stepIndex: 0,
      title: "第 1 幕：主控接单",
      description: "主控 Agent 接收含工作区路径与测试密钥的任务，主办公区展开 1 个工位。",
      agents: STEP_1_AGENTS,
    },
    {
      stepIndex: 1,
      title: "第 2 幕：并行协同",
      description: "并发拉起架构师、前端像素师、测试工程师，工位动态扩展至 4 桌。",
      agents: STEP_2_AGENTS,
    },
    {
      stepIndex: 2,
      title: "第 3 幕：茶水间咖啡",
      description: "架构师完成设计触发 Stop，工位立即收起为 3 桌，走进茶水间喝咖啡。",
      agents: STEP_3_AGENTS,
    },
    {
      stepIndex: 3,
      title: "第 4 幕：花园林荫道",
      description: "前端像素师推开玻璃推拉门前往室外花园散步，工位压缩为 2 桌。",
      agents: STEP_4_AGENTS,
    },
    {
      stepIndex: 4,
      title: "第 5 幕：全员摸鱼零空桌",
      description: "测试工程师前往花园长椅、主控 Agent 撸橘猫等待，全员休闲实现 0 空桌。",
      agents: STEP_5_AGENTS,
    },
    {
      stepIndex: 5,
      title: "第 6 幕：新消息唤醒返工",
      description: "外部新消息抵达，架构师与前端像素师触发 ! 唤醒跑回工位，瞬间展开 2 桌。",
      agents: STEP_6_AGENTS,
    },
  ],
};

function wakeAgentInPlace(
  agents: AgentSnapshot[],
  agentId: string,
  nowMs: number,
): AgentSnapshot[] {
  const updated = agents.map((agent) => {
    const copy = cloneAgent(agent);
    if (copy.id === agentId && isIdleState(copy.state)) {
      copy.state = "THINKING";
      copy.lastWokeAt = nowMs;
      copy.lastActiveAt = nowMs;
      copy.bubble = {
        ...copy.bubble,
        mode: "alert",
        outText: "！收到人工唤醒指令，正小跑回工位",
        loungeText: "收到新活动！小跑回工位",
      };
      copy.logs = [
        ...copy.logs,
        {
          stepIndex: copy.logs.length,
          timestamp: nowMs,
          direction: "SYSTEM",
          summary: "手动触发唤醒，返工继续执行任务",
          detail: `${copy.role} 从休闲区唤醒并返回办公工位。`,
        },
      ];
    }
    return copy;
  });
  return normalizeDemoAgents(updated).agents;
}

/**
 * 纯函数获取指定幕次的演示快照：支持单步循环、人工唤醒特定智能体、以及一键隐私脱敏。
 */
export function getDemoSnapshotAtStep(
  stepIndex: number,
  options: DemoSnapshotOptions = {},
): OfficeSnapshot {
  const totalSteps = DEFAULT_DEMO_SCENARIO.steps.length;
  const normalizedIndex =
    ((Math.trunc(stepIndex) % totalSteps) + totalSteps) % totalSteps;
  const step = DEFAULT_DEMO_SCENARIO.steps[normalizedIndex];
  const nowMs = options.nowMs ?? DEMO_BASE_TIME + normalizedIndex * 2000;

  let agents = (step?.agents ?? []).map((a) => {
    const copy = cloneAgent(a);
    // 在第 6 幕时，若调用方传入自定义 nowMs，同步调整本幕唤醒时间戳方便 UI 动画比对
    if (normalizedIndex === 5 && copy.lastWokeAt !== null && options.nowMs !== undefined) {
      copy.lastWokeAt = options.nowMs;
    }
    return copy;
  });

  if (options.wakeAgentId) {
    agents = wakeAgentInPlace(agents, options.wakeAgentId, nowMs);
  } else {
    agents = normalizeDemoAgents(agents).agents;
  }

  const deskCount = agents.filter((a) => a.seatedAtDesk).length;
  const activeCount = agents.filter((a) => a.logicalActive).length;

  const sessionSummary: SessionTreeSummary = {
    rootId: DEFAULT_DEMO_SCENARIO.rootId,
    title: `${DEFAULT_DEMO_SCENARIO.name}（${step?.title ?? ""}）`,
    workspaceName: DEFAULT_DEMO_SCENARIO.workspacePath,
    agentCount: agents.length,
    activeCount,
    lastActiveAt: nowMs,
    source: "demo",
  };

  const snapshot: OfficeSnapshot = {
    schemaVersion: 1,
    generatedAt: nowMs,
    mode: "demo",
    redacted: false,
    activeSession: sessionSummary,
    sessions: [sessionSummary],
    agents,
    deskCount,
    demoMeta: {
      scenarioName: DEFAULT_DEMO_SCENARIO.name,
      stepIndex: normalizedIndex,
      totalSteps,
      playing: options.playing ?? false,
    },
  };

  if (options.redact) {
    return redactSnapshot(snapshot, true);
  }
  return snapshot;
}

export function getDemoAgentLoungeFallback(agentId: string): {
  spot: LoungeSpot;
  state: "IDLE" | "LOUNGING" | "GARDEN_WALKING";
} {
  const spot = assignLoungeSpot(agentId);
  return {
    spot,
    state: loungeSpotToState(spot),
  };
}
