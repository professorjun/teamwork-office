import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  discoverOfficeSnapshot,
  type ConversationServiceClient,
} from "../../src/server/session-discovery.ts";

describe("Challenge 03: 父子会话树环形引用与恶意数据源探针", () => {
  it("A->B->A 环形 subagents/*.json 不得死循环、栈溢出或返回重复智能体，且同一连通环不应被撕裂成无根碎片", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch03-subagent-cycle-"));
    try {
      const brainDir = path.join(tmpDir, "brain");
      const dataDir = path.join(tmpDir, "data");
      fs.mkdirSync(dataDir, { recursive: true });

      const pairs: Array<[string, string]> = [
        ["conv-cycle-A", "conv-cycle-B"],
        ["conv-cycle-B", "conv-cycle-A"],
      ];
      for (const [cid, childId] of pairs) {
        const logsDir = path.join(brainDir, cid, ".system_generated", "logs");
        const subDir = path.join(brainDir, cid, ".system_generated", "subagents");
        fs.mkdirSync(logsDir, { recursive: true });
        fs.mkdirSync(subDir, { recursive: true });
        fs.writeFileSync(
          path.join(logsDir, "transcript.jsonl"),
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            created_at: "2026-12-08T08:00:00Z",
            content: `<USER_REQUEST>Task ${cid}</USER_REQUEST>`,
          }) + "\n",
          "utf8",
        );
        fs.writeFileSync(
          path.join(subDir, `${childId}.json`),
          JSON.stringify({
            conversationId: childId,
            subagentDescriptor: { role: `Role ${childId}`, typeName: "worker" },
          }),
          "utf8",
        );
      }

      const result = await discoverOfficeSnapshot({
        roots: [brainDir],
        dataDir,
        sqliteSummaryPath: null,
        conversationServiceClient: null,
      });

      const agentIds = result.snapshot.agents.map((a) => a.id);
      assert.equal(
        new Set(agentIds).size,
        agentIds.length,
        "agents 中不得包含重复智能体",
      );

      // 回归契约：A<->B 属于同一连通协同环，断环后应归入同一会话树(2个智能体且存在1个 root)
      assert.equal(
        result.snapshot.sessions.length,
        1,
        `A->B->A 环形关联不应被撕裂为多棵孤立树，实际 sessions=${JSON.stringify(result.snapshot.sessions.map((s) => ({ rootId: s.rootId, count: s.agentCount })))}`,
      );
      assert.equal(result.snapshot.agents.length, 2);
      assert.equal(
        result.snapshot.agents.some((a) => a.isRoot),
        true,
        "断环选根后会话树内必须有且仅有 1 个 isRoot=true 的主控智能体",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("模拟 ConversationService 恶意环形响应（A->B->A 与自环 C->C）不死循环、不重复且不撕裂树结构", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch03-svc-cycle-"));
    try {
      let queryCount = 0;
      const nowIso = new Date().toISOString();

      const maliciousClient: ConversationServiceClient = {
        async listConversations(params) {
          queryCount += 1;
          if (queryCount > 50) {
            throw new Error("检测到疑似无限递归查询 ConversationService");
          }
          if (!params.parentConversationId) {
            return {
              conversations: [
                {
                  id: "svc-loop-A",
                  annotations: { title: "Loop A" },
                  metadata: { parentConversationId: "svc-loop-B" },
                  state: { runState: "RUN_STATE_RUNNING", updateTime: nowIso },
                },
                {
                  id: "svc-self-C",
                  annotations: { title: "Self C" },
                  metadata: { parentConversationId: "svc-self-C" },
                  state: { runState: "RUN_STATE_RUNNING", updateTime: nowIso },
                },
              ],
            };
          }
          if (params.parentConversationId === "svc-loop-A") {
            return {
              conversations: [
                {
                  id: "svc-loop-B",
                  annotations: { title: "Loop B" },
                  metadata: { parentConversationId: "svc-loop-A" },
                  state: { runState: "RUN_STATE_RUNNING", updateTime: nowIso },
                },
              ],
            };
          }
          if (params.parentConversationId === "svc-loop-B") {
            return {
              conversations: [
                {
                  id: "svc-loop-A",
                  annotations: { title: "Loop A" },
                  metadata: { parentConversationId: "svc-loop-B" },
                  state: { runState: "RUN_STATE_RUNNING", updateTime: nowIso },
                },
              ],
            };
          }
          return {
            conversations: [
              {
                id: "svc-self-C",
                metadata: { parentConversationId: "svc-self-C" },
                state: { runState: "RUN_STATE_RUNNING", updateTime: nowIso },
              },
            ],
          };
        },
      };

      const result = await discoverOfficeSnapshot({
        roots: [],
        dataDir: tmpDir,
        sqliteSummaryPath: null,
        conversationServiceClient: maliciousClient,
      });

      assert.ok(queryCount <= 10, `防环机制应限制 RPC 查询次数，实际 ${queryCount}`);
      const ids = result.snapshot.agents.map((a) => a.id);
      assert.equal(new Set(ids).size, ids.length, "返回智能体不得重复");

      // 自环 C->C 应独立成 1 棵树
      const selfTree = result.snapshot.sessions.find((s) => s.rootId === "svc-self-C");
      assert.ok(selfTree, "自环 C->C 应自成根节点");
      assert.equal(selfTree.agentCount, 1);

      // A<->B 环应当合并为 1 棵包含 2 个智能体的会话树，而不是撕裂成 2 棵 1 节点无根树
      const loopTrees = result.snapshot.sessions.filter(
        (s) => s.rootId === "svc-loop-A" || s.rootId === "svc-loop-B",
      );
      assert.equal(
        loopTrees.length,
        1,
        `ConversationService A->B->A 环形响应不应撕裂成两棵树，实际=${JSON.stringify(loopTrees)}`,
      );
      assert.equal(loopTrees[0]?.agentCount, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
