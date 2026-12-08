import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readHookEvents } from "../../src/hook/hook-handler.ts";
import type { HookEventName } from "../../src/shared/types.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const DIST_HOOK_PATH = path.join(ROOT_DIR, "dist", "hook.mjs");

interface SpawnHookResult {
  index: number;
  eventName: HookEventName;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

function runHookSubprocess(
  index: number,
  eventName: HookEventName,
  dataDir: string,
  stdinPayload: string,
): Promise<SpawnHookResult> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [DIST_HOOK_PATH, eventName, `--data-dir=${dataDir}`],
      {
        cwd: ROOT_DIR,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (exitCode: number | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      resolve({
        index,
        eventName,
        exitCode,
        timedOut,
        stdout,
        stderr,
      });
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(-1, true);
    }, 10_000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code, false);
    });

    child.stdin.on("error", () => {
      // 子进程可能在超限丢弃时提前结束，忽略 EPIPE
    });
    child.stdin.write(stdinPayload);
    child.stdin.end();
  });
}

describe("Challenge 02: 多进程 Hook 并发写入竞态探针", () => {
  it("并发拉起 12 个 node dist/hook.mjs 子进程写入 6 类事件（含 >1.2 MiB 截断与畸形 JSON）：全部退出码 0、输出 {}\\n、无 SQLITE_BUSY 崩溃且合法事件无丢失", async () => {
    assert.equal(fs.existsSync(DIST_HOOK_PATH), true, "dist/hook.mjs 必须已构建存在");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch02-hook-race-"));

    try {
      const eventCycle: HookEventName[] = [
        "SessionStart",
        "PreInvocation",
        "PreToolUse",
        "PostToolUse",
        "PostInvocation",
        "Stop",
      ];

      const tasks: Array<Promise<SpawnHookResult>> = [];
      for (let i = 0; i < 12; i += 1) {
        const eventName = eventCycle[i % eventCycle.length]!;
        let payload: string;
        if (i === 10) {
          // > 1.2 MiB 超长 stdin，验证截断丢弃与快速安全退出
          payload = JSON.stringify({
            conversationId: "conv-oversized",
            padding: "X".repeat(1280 * 1024),
          });
        } else if (i === 11) {
          // 畸形 JSON stdin
          payload = "{broken_json_payload";
        } else {
          payload = JSON.stringify({
            conversationId: `conv-race-${i % 3}`,
            sessionId: `sess-${i}`,
            timestamp: 1733640000000 + i * 25,
            toolCall: {
              name: "run_command",
              args: { CommandLine: `echo race-${i}` },
            },
          });
        }
        tasks.push(runHookSubprocess(i, eventName, tmpDir, payload));
      }

      const results = await Promise.all(tasks);

      for (const r of results) {
        assert.equal(r.timedOut, false, `子进程 #${r.index} (${r.eventName}) 不应超时挂起`);
        assert.equal(r.exitCode, 0, `子进程 #${r.index} (${r.eventName}) 退出码必须为 0，stderr=${r.stderr}`);
        assert.equal(r.stdout, "{}\n", `子进程 #${r.index} (${r.eventName}) stdout 必须严格为 {}\\n`);
        assert.equal(
          /SQLITE_BUSY/i.test(r.stderr),
          false,
          `子进程 #${r.index} 不应向 stderr 抛出未捕获 SQLITE_BUSY: ${r.stderr}`,
        );
      }

      assert.match(
        results[10]!.stderr,
        /exceeded 1 MiB/i,
        "超 1.2 MiB 输入应触发截断丢弃日志",
      );

      // 读取落盘结果：10 个合法并发进程全部成功持久化（SQLite + 兜底 JSON 合并）
      const persisted = await readHookEvents(tmpDir);
      let totalPersisted = 0;
      for (const list of persisted.values()) {
        totalPersisted += list.length;
      }

      assert.equal(
        totalPersisted,
        10,
        `10 条合法并发事件应全部安全落盘，无大面积丢失（实际 ${totalPersisted}/10）`,
      );
      assert.equal(persisted.get("conv-oversized"), undefined, "超限输入不得落盘");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
