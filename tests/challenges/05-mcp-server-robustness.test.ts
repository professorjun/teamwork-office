import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAX_TOOL_RESULT_BYTES,
  StdioFrameDecoder,
  createMcpServer,
  type JsonRpcResponse,
} from "../../src/server/mcp-server.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const DIST_SERVER_PATH = path.join(ROOT_DIR, "dist", "server.mjs");

function encodeContentLength(obj: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

describe("Challenge 05: MCP Server 协议健壮性与边界载荷探针", () => {
  it("真实 node dist/server.mjs 处理混合帧（Content-Length + NDJSON + 分片 UTF-8）、未知工具、非法参数与未知 URI 而不崩溃", async () => {
    assert.equal(fs.existsSync(DIST_SERVER_PATH), true, "dist/server.mjs 必须存在");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch05-mcp-stdio-"));

    try {
      const child = spawn(
        process.execPath,
        [DIST_SERVER_PATH, `--data-dir=${tmpDir}`],
        {
          cwd: ROOT_DIR,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      const outDecoder = new StdioFrameDecoder();
      const received: Array<{ message: unknown; mode: string }> = [];
      let stderr = "";

      child.stdout.on("data", (chunk: Buffer) => {
        received.push(...outDecoder.feed(chunk));
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      // 1. Content-Length initialize
      child.stdin.write(
        encodeContentLength({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2026-01-26" },
        }),
      );
      // 2. Notification（无 id，不应返回响应）
      child.stdin.write(
        Buffer.from(
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
          "utf8",
        ),
      );
      // 3. NDJSON 未知工具
      child.stdin.write(
        Buffer.from(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "nonexistent_tool", arguments: {} },
          }) + "\n",
          "utf8",
        ),
      );
      // 4. Content-Length 未知 URI resources/read
      child.stdin.write(
        encodeContentLength({
          jsonrpc: "2.0",
          id: 3,
          method: "resources/read",
          params: { uri: "ui://teamwork-office/missing.html" },
        }),
      );
      // 5. NDJSON 非法参数调用 teamwork_control_demo
      child.stdin.write(
        Buffer.from(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "teamwork_control_demo", arguments: { action: "bogus" } },
          }) + "\n",
          "utf8",
        ),
      );
      // 6. 畸形 JSON 行
      child.stdin.write(Buffer.from("{broken-json\n", "utf8"));
      // 7. 分片含多字节中文的 Content-Length 帧
      const utf8Frame = encodeContentLength({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "open_teamwork_office",
          arguments: { conversationId: "中文会话测试-αβγ", demoMode: true },
        },
      });
      child.stdin.write(utf8Frame.subarray(0, 12));
      await new Promise((r) => setTimeout(r, 25));
      child.stdin.write(utf8Frame.subarray(12, 35));
      await new Promise((r) => setTimeout(r, 25));
      child.stdin.write(utf8Frame.subarray(35));

      // 等待响应输出完毕
      const deadline = Date.now() + 5000;
      while (received.length < 6 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }

      child.stdin.end();
      const exitCode = await new Promise<number | null>((resolve) => {
        child.on("close", resolve);
      });

      assert.equal(exitCode, 0, `server.mjs 应正常退出，stderr=${stderr}`);
      assert.equal(stderr, "", "正常/错误请求均不应向 stderr 泄露异常堆栈");
      assert.equal(
        received.length,
        6,
        `应收到 6 条响应（通知不回包，且 server.mjs 不得因打包了 hook-handler 而误执行 runHookCli 输出多余 {}\\n），实际 ${received.length}: ${JSON.stringify(received.map((r) => r.message))}`,
      );

      const byId = new Map<unknown, { msg: JsonRpcResponse; mode: string }>();
      for (const item of received) {
        const msg = item.message as JsonRpcResponse;
        byId.set(msg.id, { msg, mode: item.mode });
      }

      assert.equal(byId.get(1)?.mode, "content-length");
      assert.equal(byId.get(2)?.mode, "ndjson");
      assert.equal((byId.get(2)?.msg.result as { isError?: boolean })?.isError, true);
      assert.equal(byId.get(3)?.mode, "content-length");
      assert.equal(byId.get(3)?.msg.error?.code, -32002);
      assert.equal(byId.get(4)?.mode, "ndjson");
      assert.equal((byId.get(4)?.msg.result as { isError?: boolean })?.isError, true);
      assert.equal(byId.get(null)?.msg.error?.code, -32600);
      assert.equal(byId.get(5)?.mode, "content-length");
      assert.ok(byId.get(5)?.msg.result);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("回归探针：超过 1 MiB 原始快照应触发严格上限裁剪（修复 slice(-0) 失败与 toolTraces 不缩减缺陷）", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch05-payload-limit-"));
    try {
      const brainDir = path.join(tmpDir, "brain");
      const dataDir = path.join(tmpDir, "data");
      fs.mkdirSync(dataDir, { recursive: true });

      const rootCid = "root-limit-001";
      const rootLogs = path.join(brainDir, rootCid, ".system_generated", "logs");
      const rootSub = path.join(brainDir, rootCid, ".system_generated", "subagents");
      fs.mkdirSync(rootLogs, { recursive: true });
      fs.mkdirSync(rootSub, { recursive: true });
      fs.writeFileSync(
        path.join(rootLogs, "transcript.jsonl"),
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: new Date().toISOString(),
          content: "Start",
        }) + "\n",
      );

      // 构造 200 个子代理（每个含 30 条长日志和 20+ 工具轨迹）
      for (let i = 0; i < 200; i += 1) {
        const cid = `sub-lim-${String(i).padStart(3, "0")}`;
        const subLogs = path.join(brainDir, cid, ".system_generated", "logs");
        fs.mkdirSync(subLogs, { recursive: true });
        const lines: string[] = [];
        for (let s = 0; s < 30; s += 1) {
          lines.push(
            JSON.stringify({
              step_index: s * 2,
              type: "PLANNER_RESPONSE",
              created_at: new Date(Date.now() - 1000).toISOString(),
              content: `Step ${s} ` + "A".repeat(3800),
              tool_calls: [
                {
                  id: `t-${s}`,
                  name: "run_command",
                  args: { CommandLine: "echo " + "X".repeat(120) },
                },
              ],
            }),
          );
          lines.push(
            JSON.stringify({
              step_index: s * 2 + 1,
              type: "GENERIC",
              created_at: new Date(Date.now() - 500).toISOString(),
              content:
                `Created At: ${new Date().toISOString()}\nCompleted At: ${new Date().toISOString()}\n` +
                "B".repeat(200),
            }),
          );
        }
        fs.writeFileSync(path.join(subLogs, "transcript.jsonl"), lines.join("\n") + "\n");
        fs.writeFileSync(
          path.join(rootSub, `${cid}.json`),
          JSON.stringify({
            conversationId: cid,
            subagentDescriptor: {
              role: `Worker ${i} ` + "R".repeat(80),
              typeName: "worker",
            },
            state: "SUBAGENT_STATE_RUNNING",
          }),
        );
      }

      const server = createMcpServer({
        roots: [brainDir],
        dataDir,
        sqliteSummaryPath: null,
        conversationServiceClient: null,
        uiHtmlProvider: () => "<html></html>",
      });

      const resp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "teamwork_get_snapshot",
          arguments: { rootConversationId: rootCid },
        },
      });

      const structured = (resp?.result as { structuredContent?: Record<string, unknown> })
        ?.structuredContent;
      assert.ok(structured, "必须返回 structuredContent");
      const bytes = Buffer.byteLength(JSON.stringify(structured), "utf8");
      assert.ok(
        bytes <= MAX_TOOL_RESULT_BYTES,
        `structuredContent 必须被截断至 <= ${MAX_TOOL_RESULT_BYTES} bytes (768 KiB)，实际 ${bytes} bytes (> ${(bytes / 1024 / 1024).toFixed(2)} MiB)`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("回归探针：StdioFrameDecoder 应兼容 Content-Type 在 Content-Length 之前的标准 LSP 头部顺序", () => {
    const decoder = new StdioFrameDecoder();
    const body = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
      "utf8",
    );
    const frame = Buffer.concat([
      Buffer.from(
        `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n`,
        "ascii",
      ),
      body,
    ]);

    const parsed = decoder.feed(frame);
    assert.equal(
      parsed.length,
      1,
      `标准 LSP 头部顺序不应产生虚假的 NDJSON 错误帧，实际=${JSON.stringify(parsed)}`,
    );
    assert.equal(parsed[0]?.mode, "content-length");
    assert.deepEqual(parsed[0]?.message, { jsonrpc: "2.0", id: 9, method: "ping" });
  });
});
