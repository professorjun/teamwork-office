import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const DIST_HOOK_PATH = path.join(ROOT_DIR, "dist", "hook.mjs");
const DIST_SERVER_PATH = path.join(ROOT_DIR, "dist", "server.mjs");
const DIST_UI_PATH = path.join(ROOT_DIR, "dist", "ui", "index.html");
const INSTALL_SCRIPT_PATH = path.join(ROOT_DIR, "scripts", "install.mjs");
const FIXTURES_BRAIN_DIR = path.join(ROOT_DIR, "tests", "fixtures", "brain");

const REQUIRED_PLUGIN_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "assets/logo.svg",
  "dist/server.mjs",
  "dist/hook.mjs",
  "dist/ui/index.html",
] as const;

const KNOWN_SDK_URL_ALLOWLIST = [
  "http://[${",
  "https://json-schema.org/",
  "http://json-schema.org/",
  "https://github.com/modelcontextprotocol/",
  "https://*.example.com",
] as const;

interface ProcessRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function buildIsolatedEnv(
  tmpHomeDir: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ANTIGRAVITY_LS_ADDRESS;
  delete env.ANTIGRAVITY_CSRF_TOKEN;
  delete env.TEAMWORK_OFFICE_UI_HTML;
  delete env.PLUGIN_ROOT;
  delete env.PLUGIN_DATA;
  env.USERPROFILE = tmpHomeDir;
  env.HOME = tmpHomeDir;
  env.HOMEDRIVE = path.parse(tmpHomeDir).root.replace(/[\\/]+$/, "");
  env.HOMEPATH = tmpHomeDir.slice(env.HOMEDRIVE.length);
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function runProcessWithStdin(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdinText?: string;
    timeoutMs?: number;
  },
): Promise<ProcessRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd ?? ROOT_DIR,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const timeoutMs = options.timeoutMs ?? 15000;

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`子进程执行超时 (${timeoutMs}ms): ${command} ${args.join(" ")}`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText, "utf8");
    }
    child.stdin.end();
  });
}

class JsonRpcStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer: Buffer = Buffer.alloc(0);
  private readonly pending = new Map<
    number,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private nextId = 1;
  private readonly stderrLines: string[] = [];

  public constructor(
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    cwd: string = ROOT_DIR,
  ) {
    this.child = spawn(process.execPath, [DIST_SERVER_PATH, ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.onStdoutChunk(chunk);
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrLines.push(chunk.toString("utf8"));
    });
    this.child.on("exit", (code, signal) => {
      if (this.pending.size > 0) {
        const reason = new Error(
          `MCP Server 子进程提前退出 (code=${String(code)}, signal=${String(signal)}), stderr=${this.stderrLines.join("")}`,
        );
        for (const waiter of this.pending.values()) {
          waiter.reject(reason);
        }
        this.pending.clear();
      }
    });
  }

  private onStdoutChunk(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length > 0) {
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        break;
      }
      const line = this.buffer.subarray(0, nlIdx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(nlIdx + 1);
      if (line.length === 0) {
        continue;
      }
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const id = parsed.id;
      if (typeof id === "number") {
        const waiter = this.pending.get(id);
        if (waiter) {
          this.pending.delete(id);
          waiter.resolve(parsed);
        }
      }
    }
  }

  public request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 10000,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC 请求超时 (${timeoutMs}ms): ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.child.stdin.write(`${payload}\n`, "utf8");
    });
  }

  public notify(method: string, params?: Record<string, unknown>): void {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    this.child.stdin.write(`${payload}\n`, "utf8");
  }

  public async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill();
        resolve();
      }, 3000);
      this.child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.stdin.end();
    });
  }
}

async function removeDirWithRetry(dirPath: string): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    try {
      await fsp.rm(dirPath, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
}

describe("Gate 1 黑盒验收集成测试 (dist 产物端到端)", () => {
  it("子进程运行 dist/hook.mjs 处理 4 类事件均返回 {}\\n 且退出码 0，并持久化至隔离数据目录", async () => {
    assert.equal(fs.existsSync(DIST_HOOK_PATH), true, "dist/hook.mjs 必须已构建");

    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-bb-hook-"));
    const tmpHome = path.join(tmpRoot, "home");
    const cliDataDir = path.join(tmpRoot, "data-cli");
    const envDataDir = path.join(tmpRoot, "data-env");
    await fsp.mkdir(tmpHome, { recursive: true });

    try {
      const cid = "bb-hook-conv-01";
      const untouchedTranscript = path.join(tmpRoot, "never-open-transcript.jsonl");

      // 1) 通过 --data-dir 传递隔离目录，依次注入 SessionStart / PreInvocation / PostToolUse
      const cliEvents: Array<{ eventName: string; payload: Record<string, unknown> }> = [
        {
          eventName: "SessionStart",
          payload: {
            conversationId: cid,
            sessionId: "bb-sess-1",
            transcriptPath: untouchedTranscript,
            workspacePaths: ["d:\\Google Antigravity\\ai-office-share"],
            timestamp: 1765182001000,
          },
        },
        {
          eventName: "PreInvocation",
          payload: {
            conversationId: cid,
            hookEventName: "PreInvocation",
            timestamp: 1765182002000,
          },
        },
        {
          eventName: "PostToolUse",
          payload: {
            conversationId: cid,
            toolCall: {
              name: "run_command",
              args: { CommandLine: "npm test" },
            },
            timestamp: 1765182003000,
          },
        },
      ];

      for (const item of cliEvents) {
        const res = await runProcessWithStdin(
          process.execPath,
          [DIST_HOOK_PATH, item.eventName, `--data-dir=${cliDataDir}`],
          {
            env: buildIsolatedEnv(tmpHome),
            stdinText: JSON.stringify(item.payload),
          },
        );
        assert.equal(res.code, 0, `${item.eventName} 退出码必须为 0`);
        assert.equal(res.stdout, "{}\n", `${item.eventName} stdout 必须严格为 {}\\n`);
      }

      // 2) 通过 PLUGIN_DATA 环境变量注入 Stop 事件
      const stopRes = await runProcessWithStdin(
        process.execPath,
        [DIST_HOOK_PATH, "Stop"],
        {
          env: buildIsolatedEnv(tmpHome, { PLUGIN_DATA: envDataDir }),
          stdinText: JSON.stringify({
            conversationId: cid,
            fullyIdle: true,
            terminationReason: "NO_TOOL_CALL",
            timestamp: 1765182004000,
          }),
        },
      );
      assert.equal(stopRes.code, 0, "Stop 退出码必须为 0");
      assert.equal(stopRes.stdout, "{}\n", "Stop stdout 必须严格为 {}\\n");

      // 确认未创建/未打开隔离外的假定 transcript 文件
      assert.equal(fs.existsSync(untouchedTranscript), false);

      // 3) 校验两个隔离数据目录均成功落盘事件（SQLite 或 JSON 文件）
      const verifyPersistedEvents = async (
        dir: string,
        expectedEventNames: readonly string[],
      ): Promise<void> => {
        const sqlitePath = path.join(dir, "hook-events.sqlite");
        const eventsDir = path.join(dir, "events");
        const foundNames: string[] = [];

        if (fs.existsSync(sqlitePath)) {
          const { DatabaseSync } = await import("node:sqlite");
          const db = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const rows = db
              .prepare(
                "SELECT event_name, conversation_id FROM hook_events WHERE conversation_id = ? ORDER BY timestamp ASC",
              )
              .all(cid) as Array<{ event_name: string; conversation_id: string }>;
            for (const row of rows) {
              foundNames.push(row.event_name);
            }
          } finally {
            db.close();
          }
        } else if (fs.existsSync(eventsDir)) {
          const cidDir = path.join(eventsDir, cid);
          const files = (await fsp.readdir(cidDir)).filter((f) => f.endsWith(".json")).sort();
          for (const f of files) {
            const parsed = JSON.parse(
              await fsp.readFile(path.join(cidDir, f), "utf8"),
            ) as { eventName: string };
            foundNames.push(parsed.eventName);
          }
        } else {
          assert.fail(`目录 ${dir} 中未找到 hook-events.sqlite 或 events/ 落盘产物`);
        }

        assert.deepEqual(foundNames, [...expectedEventNames]);
      };

      await verifyPersistedEvents(cliDataDir, [
        "SessionStart",
        "PreInvocation",
        "PostToolUse",
      ]);
      await verifyPersistedEvents(envDataDir, ["Stop"]);
    } finally {
      await removeDirWithRetry(tmpRoot);
    }
  });

  it("子进程运行 dist/server.mjs 完成完整 MCP stdio 会话、CSP 校验、跨进程偏好持久化与脱敏验证", async () => {
    assert.equal(fs.existsSync(DIST_SERVER_PATH), true, "dist/server.mjs 必须已构建");
    assert.equal(fs.existsSync(DIST_UI_PATH), true, "dist/ui/index.html 必须已构建");

    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-bb-mcp-"));
    const tmpHome = path.join(tmpRoot, "isolated-home");
    const tmpDataDir = path.join(tmpRoot, "plugin-data");
    const isolatedBrainDir = path.join(tmpHome, ".gemini", "antigravity", "brain");

    await fsp.mkdir(tmpDataDir, { recursive: true });
    await fsp.mkdir(path.dirname(isolatedBrainDir), { recursive: true });
    // 复制测试夹具到隔离 home，绝不触碰真实 ~/.gemini
    await fsp.cp(FIXTURES_BRAIN_DIR, isolatedBrainDir, { recursive: true });

    const isolatedEnv = buildIsolatedEnv(tmpHome);
    let client1: JsonRpcStdioClient | null = null;
    let client2: JsonRpcStdioClient | null = null;

    try {
      client1 = new JsonRpcStdioClient([`--data-dir=${tmpDataDir}`], isolatedEnv);

      // 1. initialize
      const initResp = await client1.request("initialize", {
        protocolVersion: "2026-01-26",
        clientInfo: { name: "blackbox-test", version: "1.0.0" },
      });
      const initResult = initResp.result as {
        protocolVersion: string;
        capabilities: { tools?: unknown; resources?: unknown };
        serverInfo: { name: string; version: string };
      };
      assert.equal(initResult.protocolVersion, "2026-01-26");
      assert.equal(initResult.serverInfo.name, "teamwork-office");
      assert.ok(initResult.capabilities.tools);
      assert.ok(initResult.capabilities.resources);

      client1.notify("notifications/initialized");

      // 2. resources/list
      const resListResp = await client1.request("resources/list");
      const resources = (
        resListResp.result as { resources: Array<Record<string, unknown>> }
      ).resources;
      assert.equal(resources.length, 1);
      assert.equal(resources[0]?.uri, "ui://teamwork-office/index.html");
      assert.equal(resources[0]?.mimeType, "text/html;profile=mcp-app");

      // 3. resources/read 并校验与 dist/ui/index.html 一致且符合严格 CSP
      const resReadResp = await client1.request("resources/read", {
        uri: "ui://teamwork-office/index.html",
      });
      assert.equal(
        resReadResp.error,
        undefined,
        `resources/read 返回 JSON-RPC 错误: ${JSON.stringify(resReadResp.error)}`,
      );
      const contents = (
        resReadResp.result as {
          contents: Array<{
            uri: string;
            mimeType: string;
            text: string;
            _meta?: Record<string, unknown>;
          }>;
        }
      ).contents;
      assert.equal(contents.length, 1);
      const readItem = contents[0];
      assert.ok(readItem);
      assert.deepEqual(readItem._meta, {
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

      const diskHtml = await fsp.readFile(DIST_UI_PATH, "utf8");
      assert.equal(readItem.text, diskHtml, "resources/read 返回必须与 dist/ui/index.html 完全一致");
      assert.equal(/<script\b[^>]*\bsrc\s*=/i.test(readItem.text), false);
      assert.equal(/<link\b[^>]*\bhref\s*=/i.test(readItem.text), false);
      assert.equal(/wss?:\/\//i.test(readItem.text), false);
      for (const m of readItem.text.matchAll(/https?:\/\/[^\s"'`)]{0,80}/gi)) {
        const urlText = m[0];
        const allowed = KNOWN_SDK_URL_ALLOWLIST.some((prefix) =>
          urlText.startsWith(prefix),
        );
        assert.equal(allowed, true, `HTML 内存在未允许外链: ${urlText}`);
      }

      // 4. tools/list 校验 open_teamwork_office 与 4 个 app-only 工具
      const toolsListResp = await client1.request("tools/list");
      const tools = (
        toolsListResp.result as { tools: Array<Record<string, unknown>> }
      ).tools;
      assert.equal(tools.length, 5);

      const openTool = tools.find((t) => t.name === "open_teamwork_office");
      assert.ok(openTool);
      const openMeta = openTool._meta as {
        ui: { resourceUri: string };
        "com.google.antigravity/ui": {
          entrypoints: Array<{ type: string; title: string }>;
        };
      };
      assert.equal(openMeta.ui.resourceUri, "ui://teamwork-office/index.html");
      const entrypointTypes = openMeta["com.google.antigravity/ui"].entrypoints.map(
        (e) => e.type,
      );
      assert.deepEqual(entrypointTypes, ["aux_pane", "global"]);
      assert.equal(
        (openTool.inputSchema as { required?: unknown }).required,
        undefined,
        "open_teamwork_office 所有参数必须可选",
      );

      // 5. tools/call: open_teamwork_office({}) 空参数调用
      const openCallResp = await client1.request("tools/call", {
        name: "open_teamwork_office",
        arguments: {},
      });
      const openCallResult = openCallResp.result as {
        content: Array<{ type: string; text: string }>;
        structuredContent: {
          mode: string;
          sessions: Array<{ rootId: string }>;
          agents: Array<{ id: string }>;
          deskCount: number;
        };
      };
      assert.equal(openCallResult.structuredContent.mode, "live");
      assert.ok(openCallResult.content[0]?.text.includes("Teamwork 办公室"));
      assert.equal(
        openCallResult.structuredContent.sessions.length,
        2,
        "应仅发现隔离夹具中的 2 个根会话",
      );

      // 6. tools/call: teamwork_list_sessions
      const listSessResp = await client1.request("tools/call", {
        name: "teamwork_list_sessions",
        arguments: {},
      });
      const sessions = (
        listSessResp.result as {
          structuredContent: { sessions: Array<{ rootId: string }> };
        }
      ).structuredContent.sessions;
      const rootIds = sessions.map((s) => s.rootId).sort();
      assert.deepEqual(rootIds, ["root-conv-active", "root-conv-older"]);

      // 7. tools/call: teamwork_get_snapshot({ redact: false }) vs ({ redact: true })
      const rawSnapResp = await client1.request("tools/call", {
        name: "teamwork_get_snapshot",
        arguments: {
          rootConversationId: "root-conv-active",
          demoMode: false,
          redact: false,
        },
      });
      const rawSnapJson = JSON.stringify(
        (rawSnapResp.result as { structuredContent: unknown }).structuredContent,
      );
      assert.match(rawSnapJson, /sk-proj-1234567890abcdef123456/);
      assert.match(rawSnapJson, /eyJhbGciOiJIUzI1NiJ9/);
      assert.match(rawSnapJson, /Google Antigravity/);

      const redactedSnapResp = await client1.request("tools/call", {
        name: "teamwork_get_snapshot",
        arguments: {
          rootConversationId: "root-conv-active",
          demoMode: false,
          redact: true,
        },
      });
      const redactedSnapStructured = (
        redactedSnapResp.result as {
          structuredContent: { redacted: boolean };
        }
      ).structuredContent;
      const redactedSnapJson = JSON.stringify(redactedSnapStructured);
      assert.equal(redactedSnapStructured.redacted, true);
      assert.equal(
        redactedSnapJson.includes("sk-proj-1234567890abcdef123456"),
        false,
        "redact: true 必须遮蔽 API Key",
      );
      assert.equal(
        redactedSnapJson.includes("eyJhbGciOiJIUzI1NiJ9"),
        false,
        "redact: true 必须遮蔽 JWT",
      );
      assert.equal(
        redactedSnapJson.includes("d:\\\\Google Antigravity\\\\ai-office-share"),
        false,
        "redact: true 必须遮蔽本机 Windows 路径",
      );
      assert.match(redactedSnapJson, /\[REDACTED_KEY\]/);
      assert.match(redactedSnapJson, /Bearer \[REDACTED_TOKEN\]/);
      assert.match(redactedSnapJson, /\[PATH\]\/ai-office-share/);

      // 8. tools/call: teamwork_control_demo 动作测试
      const demoJumpResp = await client1.request("tools/call", {
        name: "teamwork_control_demo",
        arguments: { action: "jump", stepIndex: 4 },
      });
      const demoJumpData = (
        demoJumpResp.result as {
          structuredContent: {
            mode: string;
            deskCount: number;
            demoMeta?: { stepIndex: number };
          };
        }
      ).structuredContent;
      assert.equal(demoJumpData.mode, "demo");
      assert.equal(demoJumpData.deskCount, 0);
      assert.equal(demoJumpData.demoMeta?.stepIndex, 4);

      const demoWakeResp = await client1.request("tools/call", {
        name: "teamwork_control_demo",
        arguments: { action: "trigger_wake" },
      });
      const demoWakeData = (
        demoWakeResp.result as {
          structuredContent: { deskCount: number };
        }
      ).structuredContent;
      assert.equal(demoWakeData.deskCount, 1);

      // 9. tools/call: teamwork_set_preferences 后关闭进程，重启新进程验证持久化生效
      const setPrefResp = await client1.request("tools/call", {
        name: "teamwork_set_preferences",
        arguments: {
          redact: true,
          demoMode: true,
          selectedRootId: "root-conv-older",
          themeOverride: "dark",
        },
      });
      const savedPrefs = (
        setPrefResp.result as {
          structuredContent: {
            preferences: {
              redact: boolean;
              demoMode: boolean;
              selectedRootId?: string;
              themeOverride: string;
            };
          };
        }
      ).structuredContent.preferences;
      assert.equal(savedPrefs.redact, true);
      assert.equal(savedPrefs.demoMode, true);
      assert.equal(savedPrefs.selectedRootId, "root-conv-older");
      assert.equal(savedPrefs.themeOverride, "dark");

      await client1.close();
      client1 = null;

      // 重启全新 server.mjs 进程读取同一 --data-dir
      client2 = new JsonRpcStdioClient([`--data-dir=${tmpDataDir}`], isolatedEnv);
      await client2.request("initialize", { protocolVersion: "2026-01-26" });
      client2.notify("notifications/initialized");

      const afterRestartOpen = await client2.request("tools/call", {
        name: "open_teamwork_office",
        arguments: {},
      });
      const afterRestartData = (
        afterRestartOpen.result as {
          structuredContent: {
            mode: string;
            redacted: boolean;
            preferences: {
              redact: boolean;
              demoMode: boolean;
              selectedRootId?: string;
              themeOverride: string;
            };
          };
        }
      ).structuredContent;
      assert.equal(afterRestartData.mode, "demo", "重启后应延续保存的 demoMode=true");
      assert.equal(afterRestartData.redacted, true, "重启后应延续保存的 redact=true");
      assert.equal(afterRestartData.preferences.selectedRootId, "root-conv-older");
      assert.equal(afterRestartData.preferences.themeOverride, "dark");
    } finally {
      if (client1) {
        await client1.close();
      }
      if (client2) {
        await client2.close();
      }
      await removeDirWithRetry(tmpRoot);
    }
  });

  it("node scripts/install.mjs --target <tmpPluginDir> 完整复制必需插件文件且不含 node_modules 或源码", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-bb-install-"));
    const tmpHome = path.join(tmpRoot, "home");
    const tmpPluginDir = path.join(tmpRoot, "plugins", "teamwork-office");
    const mockHostConfig = path.join(tmpRoot, "config.json");

    await fsp.mkdir(tmpHome, { recursive: true });
    await fsp.writeFile(mockHostConfig, '{"unchanged":true}\n', "utf8");

    try {
      const res = await runProcessWithStdin(
        process.execPath,
        [INSTALL_SCRIPT_PATH, "--target", tmpPluginDir],
        {
          env: buildIsolatedEnv(tmpHome),
        },
      );
      assert.equal(res.code, 0, `安装脚本退出码应为 0，stderr=${res.stderr}`);

      for (const rel of REQUIRED_PLUGIN_FILES) {
        const targetPath = path.join(tmpPluginDir, rel);
        assert.equal(fs.existsSync(targetPath), true, `缺少插件必需文件: ${rel}`);
        const stat = await fsp.stat(targetPath);
        assert.ok(stat.isFile() && stat.size > 0, `文件大小异常: ${rel}`);
      }

      assert.equal(
        fs.existsSync(path.join(tmpPluginDir, "node_modules")),
        false,
        "插件包不得包含 node_modules",
      );
      assert.equal(
        fs.existsSync(path.join(tmpPluginDir, "src")),
        false,
        "插件包不得包含 src 源码目录",
      );
      assert.equal(
        fs.existsSync(path.join(tmpPluginDir, "tests")),
        false,
        "插件包不得包含 tests 目录",
      );
      assert.equal(
        await fsp.readFile(mockHostConfig, "utf8"),
        '{"unchanged":true}\n',
        "不得修改宿主 config.json",
      );
    } finally {
      await removeDirWithRetry(tmpRoot);
    }
  });
});
