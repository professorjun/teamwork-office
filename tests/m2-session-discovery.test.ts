import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import {
  handleHookStdin,
  MAX_EVENTS_PER_CONVERSATION,
  MAX_HOOK_STDIN_BYTES,
  readHookEvents,
  runHookCli,
  sanitizeConversationId,
} from "../src/hook/hook-handler.ts";
import {
  discoverOfficeSnapshot,
  type ConversationServiceClient,
} from "../src/server/session-discovery.ts";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "fixtures");
const FIXTURES_BRAIN = path.join(FIXTURES_DIR, "brain");
const FIXTURES_HOOKS_FILE = path.join(FIXTURES_DIR, "hooks", "events.json");

describe("M2 Hook 接收器与并发落盘 (hook-handler)", () => {
  it("支持全部 6 类 Hook 事件并发写入 node:sqlite，单会话超过 200 条自动清理且不读取宿主 transcriptPath", async () => {
    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-hook-db-"));
    try {
      const rawEvents = JSON.parse(
        await fsp.readFile(FIXTURES_HOOKS_FILE, "utf8"),
      ) as Array<{ eventName: string; payload: Record<string, unknown> }>;

      // 并发写入 6 类夹具事件
      const results = await Promise.all(
        rawEvents.map((ev) =>
          handleHookStdin(JSON.stringify(ev.payload), ev.eventName, {
            dataDir: tmpDataDir,
            useSqlite: true,
          }),
        ),
      );

      for (const res of results) {
        assert.equal(res.output, "{}");
        assert.equal(res.backend, "sqlite");
        assert.ok(res.record);
      }

      // 向同一会话再写入 215 条事件，验证保留最近 200 条清理策略
      for (let i = 0; i < 215; i += 1) {
        await handleHookStdin(
          JSON.stringify({
            conversationId: "bulk-cid",
            timestamp: 1765180800000 + i,
          }),
          "PreInvocation",
          { dataDir: tmpDataDir, useSqlite: true },
        );
      }

      const loaded = await readHookEvents(tmpDataDir, { useSqlite: true });
      const bulkList = loaded.get("bulk-cid") ?? [];
      assert.equal(bulkList.length, MAX_EVENTS_PER_CONVERSATION);
      assert.equal(bulkList[0]?.timestamp, 1765180800000 + 15);
      assert.equal(
        bulkList[bulkList.length - 1]?.timestamp,
        1765180800000 + 214,
      );

      const postTool = (loaded.get("sub-arch-01") ?? []).find(
        (e) => e.eventName === "PostToolUse",
      );
      assert.equal(postTool?.toolSuccess, false);
      assert.match(postTool?.reason ?? "", /exit status 1/);
    } finally {
      await fsp.rm(tmpDataDir, { recursive: true, force: true });
    }
  });

  it("SQLite 不可用时自动降级写入独立单事件 JSON 文件，并严格清洗路径穿越 conversationId", async () => {
    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-hook-fs-"));
    try {
      const safe = sanitizeConversationId("../../etc/passwd?a=1");
      assert.ok(!safe.includes(".."));
      assert.ok(!safe.includes("/"));
      assert.match(safe, /^[a-zA-Z0-9_-]{1,80}$/);

      const payloads = [
        { conversationId: "../../evil/cid", timestamp: 1001 },
        { conversationId: "../../evil/cid", timestamp: 1002 },
        { conversationId: "../../evil/cid", timestamp: 1003 },
      ];

      const resList = await Promise.all(
        payloads.map((p) =>
          handleHookStdin(JSON.stringify(p), "PreToolUse", {
            dataDir: tmpDataDir,
            useSqlite: false,
          }),
        ),
      );

      for (const r of resList) {
        assert.equal(r.backend, "json-file");
        assert.equal(r.output, "{}");
      }

      const eventsDir = path.join(tmpDataDir, "events", sanitizeConversationId("../../evil/cid"));
      const files = await fsp.readdir(eventsDir);
      assert.equal(files.length, 3);

      const readMap = await readHookEvents(tmpDataDir, { useSqlite: false });
      assert.equal(readMap.get("../../evil/cid")?.length, 3);
    } finally {
      await fsp.rm(tmpDataDir, { recursive: true, force: true });
    }
  });

  it("runHookCli 永远在 stdout 输出 {}\\n 并以 0 退出（包括畸形 JSON 与超 1 MiB stdin）", async () => {
    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-cli-"));
    try {
      // 1. 畸形 JSON
      const stdin1 = new PassThrough();
      let out1 = "";
      stdin1.end("{invalid-json");
      const code1 = await runHookCli(
        ["node", "hook.mjs", "Stop", `--data-dir=${tmpDataDir}`],
        {},
        stdin1,
        {
          stdout: { write: (s) => (out1 += s) },
          stderr: { write: () => undefined },
        },
      );
      assert.equal(code1, 0);
      assert.equal(out1, "{}\n");

      // 2. 超过 1 MiB 立即丢弃
      const stdin2 = new PassThrough();
      let out2 = "";
      let err2 = "";
      const bigChunk = Buffer.alloc(MAX_HOOK_STDIN_BYTES + 128, "x");
      stdin2.end(bigChunk);
      const code2 = await runHookCli(
        ["node", "hook.mjs", "SessionStart", `--data-dir=${tmpDataDir}`],
        {},
        stdin2,
        {
          stdout: { write: (s) => (out2 += s) },
          stderr: { write: (s) => (err2 += s) },
        },
      );
      assert.equal(code2, 0);
      assert.equal(out2, "{}\n");
      assert.match(err2, /exceeded 1 MiB/);
    } finally {
      await fsp.rm(tmpDataDir, { recursive: true, force: true });
    }
  });
});

describe("M2 会话树发现与多源融合 (session-discovery)", () => {
  it("正确按优先级发现主会话与全部子代理（subagents/*.json + invoke_subagent + SYSTEM_MESSAGE/messages），按活跃时间排序并支持脱敏", async () => {
    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-disc-"));
    try {
      const rawEvents = JSON.parse(
        await fsp.readFile(FIXTURES_HOOKS_FILE, "utf8"),
      ) as Array<{ eventName: string; payload: Record<string, unknown> }>;

      for (const ev of rawEvents) {
        await handleHookStdin(JSON.stringify(ev.payload), ev.eventName, {
          dataDir: tmpDataDir,
        });
      }

      const nowMs = 1765180812000; // 2026-12-08T08:00:12Z
      const res = await discoverOfficeSnapshot({
        roots: [FIXTURES_BRAIN],
        dataDir: tmpDataDir,
        sqliteSummaryPath: null,
        conversationServiceClient: null,
        nowMs,
        redact: true,
      });

      const { snapshot } = res;
      assert.equal(snapshot.mode, "live");
      assert.equal(snapshot.redacted, true);
      assert.equal(snapshot.sessions.length, 2);

      // 最新活跃的 root-conv-active 应排第一并被默认选中
      assert.equal(snapshot.sessions[0]?.rootId, "root-conv-active");
      assert.equal(snapshot.sessions[1]?.rootId, "root-conv-older");
      assert.equal(snapshot.activeSession?.rootId, "root-conv-active");

      // 树中应包含 root-conv-active, sub-arch-01, sub-pixel-02, sub-orphan-03 共 4 个智能体
      const ids = snapshot.agents.map((a) => a.id).sort();
      assert.deepEqual(ids, [
        "root-conv-active",
        "sub-arch-01",
        "sub-orphan-03",
        "sub-pixel-02",
      ]);

      const arch = snapshot.agents.find((a) => a.id === "sub-arch-01");
      const pixel = snapshot.agents.find((a) => a.id === "sub-pixel-02");
      const orphan = snapshot.agents.find((a) => a.id === "sub-orphan-03");
      assert.ok(arch && pixel && orphan);

      // sub-arch-01 有 RUNNING 工具，处于 TOOL_CALLING 且就座
      assert.equal(arch.role, "架构师");
      assert.equal(arch.state, "TOOL_CALLING");
      assert.equal(arch.seatedAtDesk, true);

      // sub-pixel-02 为 SUBAGENT_STATE_KILLED 且收到 Stop Hook，处于休闲态且不占工位
      assert.equal(pixel.seatedAtDesk, false);
      assert.ok(
        pixel.state === "LOUNGING" || pixel.state === "GARDEN_WALKING",
      );

      // 验证动态工位压缩不变式：deskCount === seatedAtDesk 数量
      const seatedCount = snapshot.agents.filter((a) => a.seatedAtDesk).length;
      assert.equal(snapshot.deskCount, seatedCount);

      // 验证全量脱敏生效（密钥、JWT、绝对路径全部被遮蔽）
      const serialized = JSON.stringify(snapshot);
      assert.ok(!serialized.includes("sk-proj-1234567890abcdef123456"));
      assert.ok(!serialized.includes("eyJhbGciOiJIUzI1NiJ9"));
      assert.ok(!serialized.includes("C:\\Users\\Demo\\secret.txt"));
      assert.ok(!serialized.includes("/Users/dev/project/secret.env"));
      assert.ok(serialized.includes("[REDACTED_KEY]"));

      // 切换到旧会话树 root-conv-older
      const olderRes = await discoverOfficeSnapshot({
        roots: [FIXTURES_BRAIN],
        dataDir: tmpDataDir,
        sqliteSummaryPath: null,
        conversationServiceClient: null,
        nowMs,
        selectedRootId: "root-conv-older",
      });
      assert.equal(olderRes.snapshot.activeSession?.rootId, "root-conv-older");
      assert.equal(olderRes.snapshot.agents.length, 1);
      assert.equal(olderRes.snapshot.agents[0]?.id, "root-conv-older");
    } finally {
      await fsp.rm(tmpDataDir, { recursive: true, force: true });
    }
  });

  it("支持第 4 级：只读 conversation_summaries.db 与 ConversationService 递归（maxDepth=4 且防环）发现多级子孙", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-l4-"));
    try {
      const dbPath = path.join(tmpDir, "conversation_summaries.db");
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          parent_conversation_id TEXT,
          root_conversation_id TEXT,
          run_state TEXT,
          last_modified_time INTEGER
        );
        INSERT INTO conversation_summaries VALUES
          ('root-conv-older', '数据库覆盖的旧会话标题', NULL, 'root-conv-older', 'RUN_STATE_IDLE', 1765180000);
      `);
      db.close();

      // 构造带深度 3 与环路测试的 Mock ConversationService
      const queriedParents: string[] = [];
      const mockClient: ConversationServiceClient = {
        async listConversations(params) {
          if (!params.parentConversationId) {
            return {
              conversations: [
                {
                  id: "svc-root",
                  annotations: { title: "远端协同主会话" },
                  state: {
                    runState: "RUN_STATE_RUNNING",
                    updateTime: "2026-12-08T08:05:00Z",
                  },
                },
              ],
            };
          }
          queriedParents.push(params.parentConversationId);
          if (params.parentConversationId === "svc-root") {
            return {
              conversations: [
                {
                  id: "svc-child-1",
                  metadata: {
                    parentConversationId: "svc-root",
                    rootConversationId: "svc-root",
                  },
                  state: {
                    summary: "子代理 1",
                    runState: "RUN_STATE_RUNNING",
                    updateTime: "2026-12-08T08:05:05Z",
                  },
                },
              ],
            };
          }
          if (params.parentConversationId === "svc-child-1") {
            return {
              conversations: [
                {
                  id: "svc-grandchild-2",
                  metadata: {
                    parentConversationId: "svc-child-1",
                    rootConversationId: "svc-root",
                  },
                  state: {
                    summary: "孙代理 2",
                    runState: "RUN_STATE_IDLE",
                    updateTime: "2026-12-08T08:04:00Z",
                  },
                },
                // 故意制造环引用 back to svc-root
                {
                  id: "svc-root",
                  metadata: {
                    parentConversationId: "svc-child-1",
                  },
                },
              ],
            };
          }
          return { conversations: [] };
        },
      };

      const dataDir = path.join(tmpDir, "data");
      fs.mkdirSync(dataDir, { recursive: true });

      const res = await discoverOfficeSnapshot({
        roots: [FIXTURES_BRAIN],
        dataDir,
        sqliteSummaryPath: dbPath,
        conversationServiceClient: mockClient,
        nowMs: Date.parse("2026-12-08T08:05:10Z"),
        selectedRootId: "svc-root",
      });

      assert.ok(queriedParents.includes("svc-root"));
      assert.ok(queriedParents.includes("svc-child-1"));
      assert.ok(queriedParents.includes("svc-grandchild-2"));
      // svc-root 不应被重复查询形成死循环
      assert.equal(
        queriedParents.filter((id) => id === "svc-root").length,
        1,
      );

      assert.equal(res.snapshot.activeSession?.rootId, "svc-root");
      assert.equal(res.snapshot.activeSession?.title, "远端协同主会话");
      const svcIds = res.snapshot.agents.map((a) => a.id).sort();
      assert.deepEqual(svcIds, ["svc-child-1", "svc-grandchild-2", "svc-root"]);

      // 同时检查 sqliteSummaryPath 读取到了 root-conv-older 的标题
      const older = res.snapshot.sessions.find(
        (s) => s.rootId === "root-conv-older",
      );
      assert.equal(older?.title, "数据库覆盖的旧会话标题");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("A->B->A 与 A->B->C->A 环形父子引用确定性断环合并为单一会话树（仅 1 个 isRoot）", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-cycle-"));
    try {
      const brainDir = path.join(tmpDir, "brain");
      const dataDir = path.join(tmpDir, "data");
      await fsp.mkdir(dataDir, { recursive: true });

      // 构造 3 节点环：cycle-b -> cycle-a, cycle-c -> cycle-b, cycle-a -> cycle-c
      // 其中 cycle-a 含有 USER_INPUT，应被选为唯一 rootId
      const nodes = [
        {
          id: "cycle-a",
          steps: [
            {
              step_index: 0,
              type: "SYSTEM_MESSAGE",
              created_at: "2026-12-08T08:00:00Z",
              content: "<SYSTEM_MESSAGE>\n[Message] sender=cycle-c content=回环测试\n</SYSTEM_MESSAGE>",
            },
            {
              step_index: 1,
              type: "USER_INPUT",
              created_at: "2026-12-08T08:00:01Z",
              content: "<USER_REQUEST>\n主任务入口\n</USER_REQUEST>",
            },
          ],
        },
        {
          id: "cycle-b",
          steps: [
            {
              step_index: 0,
              type: "SYSTEM_MESSAGE",
              created_at: "2026-12-08T08:00:02Z",
              content: "<SYSTEM_MESSAGE>\n[Message] sender=cycle-a content=子任务 B\n</SYSTEM_MESSAGE>",
            },
          ],
        },
        {
          id: "cycle-c",
          steps: [
            {
              step_index: 0,
              type: "SYSTEM_MESSAGE",
              created_at: "2026-12-08T08:00:03Z",
              content: "<SYSTEM_MESSAGE>\n[Message] sender=cycle-b content=子任务 C\n</SYSTEM_MESSAGE>",
            },
          ],
        },
      ];

      for (const n of nodes) {
        const logsDir = path.join(brainDir, n.id, ".system_generated", "logs");
        await fsp.mkdir(logsDir, { recursive: true });
        await fsp.writeFile(
          path.join(logsDir, "transcript.jsonl"),
          n.steps.map((s) => JSON.stringify(s)).join("\n"),
          "utf8",
        );
      }

      const res = await discoverOfficeSnapshot({
        roots: [brainDir],
        dataDir,
        sqliteSummaryPath: null,
        conversationServiceClient: null,
        nowMs: Date.parse("2026-12-08T08:00:05Z"),
      });

      // 整个 3 节点环必须合并为 1 棵会话树
      assert.equal(res.snapshot.sessions.length, 1);
      assert.equal(res.snapshot.agents.length, 3);
      const roots = res.snapshot.agents.filter((a) => a.isRoot);
      assert.equal(roots.length, 1);
      assert.equal(roots[0]?.id, "cycle-a");
      assert.equal(roots[0]?.parentId, null);
      for (const agent of res.snapshot.agents) {
        assert.equal(agent.rootId, "cycle-a");
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
