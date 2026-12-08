import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { resolvePluginDataDir } from "../src/shared/data-dir.ts";
import {
  DEFAULT_DEMO_SCENARIO,
  getDemoSnapshotAtStep,
} from "../src/shared/demo-scenarios.ts";
import {
  assignLoungeSpot,
  isIdleState,
  reconcileAgentStates,
} from "../src/shared/state-machine.ts";
import type { PreviousAgentState, RawAgentInput } from "../src/shared/types.ts";

function makeInput(overrides: Partial<RawAgentInput> & { id: string }): RawAgentInput {
  return {
    parentId: null,
    rootId: "root-1",
    role: "测试代理",
    typeName: "worker",
    isRoot: false,
    model: "gemini-2.5-pro",
    tokens: { input: 100, output: 50, cacheRead: 0 },
    lastActiveAt: 10_000,
    logs: [],
    toolTraces: [],
    ...overrides,
  };
}

describe("M1 数据目录解析 (resolvePluginDataDir)", () => {
  it("严格遵循 --data-dir=... -> env.PLUGIN_DATA -> homeDir/.gemini/teamwork-office-data 优先级", () => {
    const homeDir = "C:\\Users\\Demo";
    const env = { PLUGIN_DATA: "D:\\EnvData\\teamwork-office" };

    assert.equal(
      resolvePluginDataDir(
        ["node", "server.mjs", "--data-dir=D:\\CliData\\office"],
        env,
        homeDir,
      ),
      "D:\\CliData\\office",
    );

    assert.equal(
      resolvePluginDataDir(["node", "server.mjs", "--data-dir="], env, homeDir),
      "D:\\EnvData\\teamwork-office",
    );

    assert.equal(
      resolvePluginDataDir(["node", "server.mjs"], {}, homeDir),
      path.join(homeDir, ".gemini", "teamwork-office-data"),
    );
  });
});

describe("M1 动态状态机 (reconcileAgentStates)", () => {
  it("严格遵循动态工位压缩不变式：仅工作态就座，连续 deskIndex，0 空桌", () => {
    const now = 20_000;
    const inputs: RawAgentInput[] = [
      makeInput({
        id: "root",
        isRoot: true,
        role: "主控",
        lastActiveAt: 19_000,
        latestStepType: "USER_INPUT",
      }),
      makeInput({
        id: "sub-a",
        parentId: "root",
        role: "架构师",
        lastActiveAt: 19_500,
        hasRunningTool: true,
      }),
      makeInput({
        id: "sub-b",
        parentId: "root",
        role: "前端",
        lastActiveAt: 19_200,
        latestHook: {
          eventName: "PostToolUse",
          conversationId: "sub-b",
          timestamp: 19_200,
        },
      }),
    ];

    const r1 = reconcileAgentStates(inputs, null, now);
    assert.equal(r1.deskCount, 3);
    assert.deepEqual(
      r1.agents.map((a) => [a.id, a.state, a.seatedAtDesk, a.deskIndex]),
      [
        ["root", "THINKING", true, 0],
        ["sub-a", "TOOL_CALLING", true, 1],
        ["sub-b", "WORKING", true, 2],
      ],
    );

    // sub-a 收到 Stop 事件立即离座，工位压缩为 2 桌 (0, 1)，无空桌
    const r2 = reconcileAgentStates(
      [
        inputs[0]!,
        {
          ...inputs[1]!,
          hasRunningTool: false,
          latestHook: {
            eventName: "Stop",
            conversationId: "sub-a",
            timestamp: 20_500,
            fullyIdle: true,
          },
        },
        inputs[2]!,
      ],
      r1.nextStates,
      20_600,
    );
    assert.equal(r2.deskCount, 2);
    const subA = r2.agents.find((a) => a.id === "sub-a")!;
    const subB = r2.agents.find((a) => a.id === "sub-b")!;
    assert.equal(subA.seatedAtDesk, false);
    assert.equal(subA.deskIndex, null);
    assert.equal(isIdleState(subA.state), true);
    assert.equal(subB.seatedAtDesk, true);
    assert.equal(subB.deskIndex, 1);

    // 全部进入空闲后，deskCount 严格为 0
    const r3 = reconcileAgentStates(
      inputs.map((inp) => ({
        ...inp,
        hasRunningTool: false,
        latestHook: {
          eventName: "Stop",
          conversationId: inp.id,
          timestamp: 25_000,
          fullyIdle: true,
        },
      })),
      r2.nextStates,
      25_100,
    );
    assert.equal(r3.deskCount, 0);
    assert.equal(r3.agents.every((a) => !a.seatedAtDesk && a.deskIndex === null), true);
  });

  it("派发子代理等待空闲：waitingForSubagent 经过 waitSubagentIdleMs (1500ms) 即转空闲，无需等待 15s", () => {
    const baseInput = makeInput({
      id: "root-wait",
      isRoot: true,
      lastActiveAt: 10_000,
      waitingForSubagent: true,
      waitingSince: 10_000,
    });

    // 1000ms 时仍保持工作态
    const beforeThreshold = reconcileAgentStates([baseInput], null, 11_000);
    assert.equal(beforeThreshold.deskCount, 1);
    assert.equal(beforeThreshold.agents[0]?.seatedAtDesk, true);

    // 1500ms 达到防抖阈值即刻离座去摸鱼/散步
    const afterThreshold = reconcileAgentStates(
      [baseInput],
      beforeThreshold.nextStates,
      11_500,
    );
    assert.equal(afterThreshold.deskCount, 0);
    assert.equal(afterThreshold.agents[0]?.seatedAtDesk, false);
    assert.equal(isIdleState(afterThreshold.agents[0]!.state), true);
    assert.ok(afterThreshold.agents[0]?.loungeSpot !== null);
  });

  it("RUN_STATE_IDLE 遵循 minWorkDisplayMs (2000ms) 防抖，SUBAGENT_STATE_KILLED 立即转空闲", () => {
    const idleRunInput = makeInput({
      id: "agent-run-idle",
      lastActiveAt: 10_000,
      conversationRunState: "RUN_STATE_IDLE",
    });

    const tooEarly = reconcileAgentStates([idleRunInput], null, 11_200);
    assert.equal(tooEarly.deskCount, 1);

    const debounced = reconcileAgentStates([idleRunInput], tooEarly.nextStates, 12_000);
    assert.equal(debounced.deskCount, 0);
    assert.equal(isIdleState(debounced.agents[0]!.state), true);

    const killedInput = makeInput({
      id: "agent-killed",
      lastActiveAt: 10_000,
      subagentState: "SUBAGENT_STATE_KILLED",
    });
    const killedRes = reconcileAgentStates([killedInput], null, 10_100);
    assert.equal(killedRes.deskCount, 0);
    assert.equal(isIdleState(killedRes.agents[0]!.state), true);
  });

  it("多个空闲智能体落入同一 LoungeSpot 时分配递增防重叠 loungeSlot (0, 1, 2...)", () => {
    const targetSpot = assignLoungeSpot("seed-0");
    const sameSpotIds: string[] = [];
    for (let i = 0; i < 100 && sameSpotIds.length < 3; i += 1) {
      const candidate = `agent-slot-${i}`;
      if (assignLoungeSpot(candidate) === targetSpot) {
        sameSpotIds.push(candidate);
      }
    }
    assert.equal(sameSpotIds.length, 3);

    const res = reconcileAgentStates(
      sameSpotIds.map((id) =>
        makeInput({
          id,
          lastActiveAt: 1_000,
          latestHook: {
            eventName: "Stop",
            conversationId: id,
            timestamp: 1_000,
            fullyIdle: true,
          },
        }),
      ),
      null,
      5_000,
    );

    assert.equal(res.deskCount, 0);
    assert.deepEqual(
      res.agents.map((a) => a.loungeSlot).sort((a, b) => a - b),
      [0, 1, 2],
    );
    assert.equal(res.agents.every((a) => a.loungeSpot === targetSpot), true);
  });

  it("从休闲态检测到新活动时记录 lastWokeAt = nowMs 并直接跃迁为对应逻辑活跃态", () => {
    const prev = new Map<string, PreviousAgentState>([
      [
        "sub-wake",
        {
          state: "GARDEN_WALKING",
          lastActiveAt: 10_000,
          lastWokeAt: null,
          loungeSpot: "garden_path",
        },
      ],
    ]);

    const wokeInput = makeInput({
      id: "sub-wake",
      lastActiveAt: 30_000,
      latestStepType: "SYSTEM_MESSAGE",
      latestHook: {
        eventName: "PreInvocation",
        conversationId: "sub-wake",
        timestamp: 30_000,
      },
    });

    const res = reconcileAgentStates([wokeInput], prev, 30_050);
    assert.equal(res.deskCount, 1);
    const agent = res.agents[0]!;
    assert.equal(agent.state, "THINKING");
    assert.equal(agent.logicalActive, true);
    assert.equal(agent.seatedAtDesk, true);
    assert.equal(agent.deskIndex, 0);
    assert.equal(agent.lastWokeAt, 30_050);
    assert.equal(agent.bubble.mode, "alert");
  });
});

describe("M1 演示/沙盒剧本 (DEFAULT_DEMO_SCENARIO & getDemoSnapshotAtStep)", () => {
  it("完整包含 6 幕且每幕工位数严格等于就座工作人数（0 空桌）", () => {
    assert.equal(DEFAULT_DEMO_SCENARIO.steps.length, 6);

    const expectedDesks = [1, 4, 3, 2, 0, 2];
    for (let step = 0; step < 6; step += 1) {
      const snap = getDemoSnapshotAtStep(step);
      assert.equal(snap.mode, "demo");
      assert.equal(snap.demoMeta?.stepIndex, step);
      assert.equal(snap.demoMeta?.totalSteps, 6);
      assert.equal(snap.deskCount, expectedDesks[step]);
      assert.equal(
        snap.deskCount,
        snap.agents.filter((a) => a.seatedAtDesk).length,
      );

      // 校验 deskIndex 连续性
      const deskIndices = snap.agents
        .filter((a) => a.seatedAtDesk)
        .map((a) => a.deskIndex);
      assert.deepEqual(
        deskIndices,
        Array.from({ length: expectedDesks[step]! }, (_, i) => i),
      );
    }

    // 第 5 幕：全员 0 工位，全员都在休闲区
    const step5 = getDemoSnapshotAtStep(4);
    assert.equal(step5.deskCount, 0);
    assert.equal(step5.agents.every((a) => isIdleState(a.state)), true);

    // 第 6 幕：2 名智能体具有 lastWokeAt 与 alert 气泡
    const step6 = getDemoSnapshotAtStep(5, { nowMs: 99_999 });
    const wokeAgents = step6.agents.filter((a) => a.lastWokeAt === 99_999);
    assert.equal(wokeAgents.length, 2);
    assert.equal(wokeAgents.every((a) => a.bubble.mode === "alert"), true);
  });

  it("支持 trigger wake 与一键脱敏模式联动", () => {
    const wokeStep5 = getDemoSnapshotAtStep(4, {
      wakeAgentId: "demo-root-orchestrator",
      nowMs: 88_888,
      redact: true,
    });
    assert.equal(wokeStep5.redacted, true);
    assert.equal(wokeStep5.deskCount, 1);
    const root = wokeStep5.agents.find((a) => a.id === "demo-root-orchestrator")!;
    assert.equal(root.seatedAtDesk, true);
    assert.equal(root.lastWokeAt, 88_888);
    assert.ok(!JSON.stringify(wokeStep5).includes("sk-demo-1234567890abcdef123456"));
  });
});
