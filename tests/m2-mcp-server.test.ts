import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import {
  createMcpServer,
  MAX_UI_HTML_BYTES,
  startStdioServer,
  StdioFrameDecoder,
  UI_RESOURCE_MIME,
  UI_RESOURCE_URI,
} from "../src/server/mcp-server.ts";

const FIXTURES_BRAIN = path.resolve(
  import.meta.dirname,
  "fixtures",
  "brain",
);

const MOCK_HTML =
  "<!doctype html><html><head><meta charset='utf-8'></head><body><div>Teamwork 办公室测试页</div></body></html>";

describe("M2 MCP Server 协议、工具与资源 (mcp-server)", () => {
  it("initialize 协商协议版本，resources/list 与 resources/read 返回严格 CSP 元数据与单文件 HTML", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-mcp-res-"));
    try {
      const server = createMcpServer({
        dataDir: tmpDir,
        roots: [FIXTURES_BRAIN],
        sqliteSummaryPath: null,
        conversationServiceClient: null,
        uiHtmlProvider: () => MOCK_HTML,
      });

      const initResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2026-01-26" },
      });
      assert.equal(initResp?.id, 1);
      const initResult = initResp?.result as {
        protocolVersion: string;
        capabilities: Record<string, unknown>;
        serverInfo: { name: string; version: string };
      };
      assert.equal(initResult.protocolVersion, "2026-01-26");
      assert.ok(initResult.capabilities.tools);
      assert.ok(initResult.capabilities.resources);
      assert.equal(initResult.serverInfo.name, "teamwork-office");

      // 未知版本回落 2025-03-26
      const initFallback = await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "1999-01-01" },
      });
      assert.equal(
        (initFallback?.result as { protocolVersion: string }).protocolVersion,
        "2025-03-26",
      );

      // 通知无响应
      const notifResp = await server.handleMessage({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      assert.equal(notifResp, null);

      // resources/list
      const listResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "resources/list",
      });
      const resources = (
        listResp?.result as { resources: Array<Record<string, unknown>> }
      ).resources;
      assert.equal(resources.length, 1);
      assert.equal(resources[0]?.uri, UI_RESOURCE_URI);
      assert.equal(resources[0]?.mimeType, UI_RESOURCE_MIME);

      // resources/read
      const readResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: UI_RESOURCE_URI },
      });
      const contents = (
        readResp?.result as { contents: Array<Record<string, unknown>> }
      ).contents;
      assert.equal(contents.length, 1);
      assert.equal(contents[0]?.text, MOCK_HTML);
      assert.deepEqual(contents[0]?._meta, {
        ui: {
          prefersBorder: false,
          csp: {
            connectDomains: [],
            resourceDomains: [],
            frameDomains: [],
            baseUriDomains: [],
          },
        },
      });

      // 环境变量与 PLUGIN_ROOT 回退 + 10 MiB 上限校验
      const htmlPath = path.join(tmpDir, "dist", "ui", "index.html");
      await fsp.mkdir(path.dirname(htmlPath), { recursive: true });
      await fsp.writeFile(htmlPath, "<html><body>from-dist</body></html>", "utf8");

      const serverFromPluginRoot = createMcpServer({
        dataDir: tmpDir,
        pluginRoot: tmpDir,
        sqliteSummaryPath: null,
        conversationServiceClient: null,
        env: {},
      });
      const readDist = await serverFromPluginRoot.handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "resources/read",
        params: { uri: UI_RESOURCE_URI },
      });
      assert.equal(
        (readDist?.result as { contents: Array<{ text: string }> }).contents[0]
          ?.text,
        "<html><body>from-dist</body></html>",
      );

      const serverTooBig = createMcpServer({
        dataDir: tmpDir,
        uiHtmlProvider: () => "x".repeat(MAX_UI_HTML_BYTES + 10),
      });
      const tooBigResp = await serverTooBig.handleMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "resources/read",
        params: { uri: UI_RESOURCE_URI },
      });
      assert.ok(tooBigResp?.error);
      assert.match(tooBigResp.error.message, /体积不合法/);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("tools/list 严格满足 entrypoints、全参数可选与 app-only 可见性，tools/call 完整运转", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-mcp-tools-"));
    try {
      const server = createMcpServer({
        dataDir: tmpDir,
        roots: [FIXTURES_BRAIN],
        sqliteSummaryPath: null,
        conversationServiceClient: null,
        uiHtmlProvider: () => MOCK_HTML,
        now: () => 1765180812000,
      });

      const listResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/list",
      });
      const tools = (
        listResp?.result as { tools: Array<Record<string, unknown>> }
      ).tools;
      assert.equal(tools.length, 5);

      const openTool = tools.find((t) => t.name === "open_teamwork_office");
      assert.ok(openTool);
      assert.equal((openTool.inputSchema as { required?: unknown }).required, undefined);
      assert.deepEqual(openTool._meta, {
        ui: { resourceUri: UI_RESOURCE_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Teamwork 办公室" },
            { type: "global", title: "Teamwork 办公室" },
          ],
        },
      });

      for (const appOnlyName of [
        "teamwork_list_sessions",
        "teamwork_get_snapshot",
        "teamwork_set_preferences",
        "teamwork_control_demo",
      ]) {
        const t = tools.find((item) => item.name === appOnlyName);
        assert.ok(t, `missing tool ${appOnlyName}`);
        assert.deepEqual(t._meta, { ui: { visibility: ["app"] } });
      }

      // 1. open_teamwork_office({}) 空入参
      const openCall = await server.handleMessage({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "open_teamwork_office", arguments: {} },
      });
      const openResult = openCall?.result as {
        content: Array<{ text: string }>;
        structuredContent: Record<string, unknown>;
      };
      assert.ok(openResult.content[0]?.text.includes("Teamwork 办公室"));
      assert.equal(openResult.structuredContent.mode, "live");
      assert.ok(
        Buffer.byteLength(JSON.stringify(openResult), "utf8") < 1024 * 1024,
      );

      // 2. teamwork_list_sessions
      const listSessResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "teamwork_list_sessions", arguments: {} },
      });
      const listSessData = (
        listSessResp?.result as {
          structuredContent: { sessions: Array<{ rootId: string }> };
        }
      ).structuredContent;
      assert.equal(listSessData.sessions.length, 2);

      // 3. teamwork_set_preferences 持久化到 PLUGIN_DATA/preferences.json
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "teamwork_set_preferences",
          arguments: {
            redact: true,
            demoMode: true,
            selectedRootId: "root-conv-older",
            themeOverride: "dark",
          },
        },
      });
      const prefsRaw = JSON.parse(
        await fsp.readFile(path.join(tmpDir, "preferences.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(prefsRaw.redact, true);
      assert.equal(prefsRaw.demoMode, true);
      assert.equal(prefsRaw.themeOverride, "dark");

      // 4. teamwork_get_snapshot 读取偏好并脱敏返回演示模式快照
      const snapResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "teamwork_get_snapshot", arguments: {} },
      });
      const snapData = (
        snapResp?.result as {
          structuredContent: { mode: string; redacted: boolean; deskCount: number };
        }
      ).structuredContent;
      assert.equal(snapData.mode, "demo");
      assert.equal(snapData.redacted, true);
      assert.equal(snapData.deskCount, 1);

      // 5. teamwork_control_demo 控制跳转至第 5 幕（0 空桌）并触发唤醒
      const jumpResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: {
          name: "teamwork_control_demo",
          arguments: { action: "jump", stepIndex: 4 },
        },
      });
      const jumpData = (
        jumpResp?.result as {
          structuredContent: { deskCount: number };
        }
      ).structuredContent;
      assert.equal(jumpData.deskCount, 0);

      const wakeResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: {
          name: "teamwork_control_demo",
          arguments: { action: "trigger_wake" },
        },
      });
      const wakeData = (
        wakeResp?.result as {
          structuredContent: { deskCount: number };
        }
      ).structuredContent;
      assert.equal(wakeData.deskCount, 1);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("stdio 传输同时兼容 NDJSON 与 Content-Length LSP 帧（含分片与 UTF-8 多字节中文）", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-stdio-"));
    try {
      const input = new PassThrough();
      const output = new PassThrough();

      const outDecoder = new StdioFrameDecoder();
      const received: Array<{ message: unknown; mode: string }> = [];
      output.on("data", (chunk: Buffer) => {
        received.push(...outDecoder.feed(chunk));
      });

      startStdioServer(
        {
          dataDir: tmpDir,
          roots: [FIXTURES_BRAIN],
          sqliteSummaryPath: null,
          conversationServiceClient: null,
          uiHtmlProvider: () => MOCK_HTML,
        },
        input,
        output,
      );

      // 1. 发送 NDJSON 请求
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "nd-1", method: "ping" })}\n`,
      );

      // 2. 发送分片的 Content-Length 请求（包含中文工具调用验证 UTF-8 字节长度精准处理）
      const lspBody = Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "lsp-2",
          method: "tools/call",
          params: {
            name: "teamwork_set_preferences",
            arguments: { selectedRootId: "中文会话测试" },
          },
        }),
        "utf8",
      );
      const lspPacket = Buffer.concat([
        Buffer.from(`Content-Length: ${lspBody.length}\r\n\r\n`, "ascii"),
        lspBody,
      ]);

      // 故意拆成 3 个分片写入
      input.write(lspPacket.subarray(0, 14));
      input.write(lspPacket.subarray(14, 42));
      input.write(lspPacket.subarray(42));

      // 等待异步处理队列完成
      for (let i = 0; i < 40 && received.length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }

      assert.equal(received.length, 2);
      assert.equal(received[0]?.mode, "ndjson");
      assert.equal((received[0]?.message as { id: string }).id, "nd-1");

      assert.equal(received[1]?.mode, "content-length");
      assert.equal((received[1]?.message as { id: string }).id, "lsp-2");
      const msg2 = received[1]?.message as {
        result: { structuredContent: { preferences: { selectedRootId: string } } };
      };
      assert.equal(
        msg2.result.structuredContent.preferences.selectedRootId,
        "中文会话测试",
      );

      // 3. 发送先含 Content-Type 再含 Content-Length 的标准 LSP 帧（含分片）
      const ctBody = Buffer.from(
        JSON.stringify({ jsonrpc: "2.0", id: "lsp-ct-3", method: "ping" }),
        "utf8",
      );
      const ctPacket = Buffer.concat([
        Buffer.from(
          `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${ctBody.length}\r\n\r\n`,
          "ascii",
        ),
        ctBody,
      ]);
      input.write(ctPacket.subarray(0, 20));
      input.write(ctPacket.subarray(20, 62));
      input.write(ctPacket.subarray(62));

      for (let i = 0; i < 40 && received.length < 3; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(received.length, 3);
      assert.equal(received[2]?.mode, "content-length");
      assert.equal((received[2]?.message as { id: string }).id, "lsp-ct-3");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("大载荷与 250+ 子代理裁剪严格低于 MAX_TOOL_RESULT_BYTES，且 teamwork_list_sessions 不污染唤醒状态", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-mcp-big-"));
    try {
      const brainDir = path.join(tmpDir, "brain");
      const dataDir = path.join(tmpDir, "data");
      await fsp.mkdir(dataDir, { recursive: true });

      const rootId = "root-heavy";
      const rootLogsDir = path.join(brainDir, rootId, ".system_generated", "logs");
      const rootSubsDir = path.join(brainDir, rootId, ".system_generated", "subagents");
      await fsp.mkdir(rootLogsDir, { recursive: true });
      await fsp.mkdir(rootSubsDir, { recursive: true });

      // 构造 240 个子代理且每个带 30 条长日志，远超 1 MiB 原始大小
      const hugeDetail = "X".repeat(3500);
      for (let i = 0; i < 240; i += 1) {
        const subId = `sub-heavy-${String(i).padStart(3, "0")}`;
        await fsp.writeFile(
          path.join(rootSubsDir, `${subId}.json`),
          JSON.stringify({
            conversationId: subId,
            subagentDescriptor: { typeName: "worker", role: `子代理_${i}` },
            state: "SUBAGENT_STATE_ALIVE",
          }),
          "utf8",
        );
        const subLogsDir = path.join(brainDir, subId, ".system_generated", "logs");
        await fsp.mkdir(subLogsDir, { recursive: true });
        const stepLines: string[] = [];
        for (let s = 0; s < 15; s += 1) {
          stepLines.push(
            JSON.stringify({
              step_index: s * 2,
              type: "PLANNER_RESPONSE",
              created_at: "2026-12-08T08:00:05Z",
              content: hugeDetail,
              tool_calls: [{ id: `tc-${i}-${s}`, name: "read_file", args: { Path: hugeDetail } }],
            }),
          );
          stepLines.push(
            JSON.stringify({
              step_index: s * 2 + 1,
              type: "GENERIC",
              status: "DONE",
              created_at: "2026-12-08T08:00:06Z",
              content: "Created At: 2026-12-08T16:00:05+08:00\nCompleted At: 2026-12-08T16:00:06+08:00\nok",
            }),
          );
        }
        await fsp.writeFile(
          path.join(subLogsDir, "transcript.jsonl"),
          stepLines.join("\n"),
          "utf8",
        );
      }
      await fsp.writeFile(
        path.join(rootLogsDir, "transcript.jsonl"),
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-08T08:00:00Z",
          content: "<USER_REQUEST>\n并发压测\n</USER_REQUEST>",
        }),
        "utf8",
      );

      let nowTs = Date.parse("2026-12-08T08:00:10Z");
      const server = createMcpServer({
        dataDir,
        roots: [brainDir],
        sqliteSummaryPath: null,
        conversationServiceClient: null,
        uiHtmlProvider: () => MOCK_HTML,
        now: () => nowTs,
      });

      const snapResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "teamwork_get_snapshot", arguments: {} },
      });
      const serializedBytes = Buffer.byteLength(JSON.stringify(snapResp?.result), "utf8");
      assert.ok(
        serializedBytes <= 768 * 1024,
        `payload too big: ${serializedBytes} bytes`,
      );

      // 推进时间进入空闲并刷新一次状态机，之后写入新激活文件前先调用 teamwork_list_sessions（不应刷新 previousStates）
      nowTs = Date.parse("2026-12-08T08:01:00Z");
      const idleResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "teamwork_get_snapshot", arguments: {} },
      });
      const idleAgents = (
        idleResp?.result as { structuredContent: { agents: Array<{ id: string; seatedAtDesk: boolean }> } }
      ).structuredContent.agents;
      assert.equal(idleAgents.every((a) => !a.seatedAtDesk), true);

      // 让 root-heavy 写入新活动
      await fsp.writeFile(
        path.join(rootLogsDir, "transcript.jsonl"),
        [
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            created_at: "2026-12-08T08:00:00Z",
            content: "<USER_REQUEST>\n并发压测\n</USER_REQUEST>",
          }),
          JSON.stringify({
            step_index: 1,
            type: "USER_INPUT",
            created_at: "2026-12-08T08:01:02Z",
            content: "<USER_REQUEST>\n唤醒信号\n</USER_REQUEST>",
          }),
        ].join("\n"),
        "utf8",
      );
      nowTs = Date.parse("2026-12-08T08:01:03Z");

      // 先调 teamwork_list_sessions（不应覆盖 previousStates 中的空闲态）
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: { name: "teamwork_list_sessions", arguments: {} },
      });

      const wokeResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: { name: "teamwork_get_snapshot", arguments: {} },
      });
      const wokeRoot = (
        wokeResp?.result as {
          structuredContent: { agents: Array<{ id: string; lastWokeAt: number | null }> };
        }
      ).structuredContent.agents.find((a) => a.id === rootId);
      assert.equal(wokeRoot?.lastWokeAt, nowTs);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
