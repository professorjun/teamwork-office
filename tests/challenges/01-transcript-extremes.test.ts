import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  parseTranscriptSources,
  unwrapArgValue,
} from "../../src/server/transcript-parser.ts";

describe("Challenge 01: Transcript 极端畸形与大数据量探针", () => {
  it("620 步超大文件 + UTF-8 BOM + CRLF + 100KB 单行 + 非对象行 + 尾部半截 JSON：保留前5步含 sender= 且性能内存可控", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch01-transcript-"));
    try {
      const tPath = path.join(tmpDir, "transcript.jsonl");
      const lines: string[] = [];

      // step 0: USER_INPUT 含 100 KB 文本
      lines.push(
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-08T08:00:00Z",
          content: `<USER_REQUEST>启动大规模任务 ${"A".repeat(102_400)}</USER_REQUEST>`,
        }),
      );
      // step 1: SYSTEM_MESSAGE 含 sender= 父会话关联
      lines.push(
        JSON.stringify({
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-08T08:00:01Z",
          content:
            "<SYSTEM_MESSAGE>[Message] sender=conv-root-parent-001 content=请完成边界验证</SYSTEM_MESSAGE>",
        }),
      );
      // step 2..4: 前 5 步内普通内容
      for (let i = 2; i < 5; i += 1) {
        lines.push(
          JSON.stringify({
            step_index: i,
            type: "PLANNER_RESPONSE",
            created_at: `2026-12-08T08:00:0${i}Z`,
            content: `早期规划步骤 ${i}`,
          }),
        );
      }

      // 穿插各类畸形与非对象 JSON 行
      lines.push("12345");
      lines.push('["array","line"]');
      lines.push('"plain-string"');
      lines.push("null");
      lines.push(JSON.stringify({ missingType: true }));
      lines.push("{corrupt-json-line");

      // 追加 615 步（含每 100 步 100 KB 大行）
      for (let i = 5; i < 620; i += 1) {
        lines.push(
          JSON.stringify({
            step_index: i,
            type: i % 2 === 0 ? "PLANNER_RESPONSE" : "GENERIC",
            created_at: new Date(
              Date.parse("2026-12-08T08:00:00Z") + i * 1000,
            ).toISOString(),
            content:
              i % 100 === 0
                ? `大文本步骤 ${i} ` + "B".repeat(102_400)
                : `常规输出步骤 ${i}`,
          }),
        );
      }

      // 尾部半截 JSON
      lines.push('{"step_index":620,"type":"PLANNER_RESPONSE","content":"half');

      fs.writeFileSync(tPath, "\uFEFF" + lines.join("\r\n"), "utf8");

      const t0 = performance.now();
      const parsed = await parseTranscriptSources({ transcriptPath: tPath });
      const elapsedMs = performance.now() - t0;

      assert.equal(parsed.totalStepsSeen, 620, "应统计全部 620 个合法步骤");
      assert.equal(parsed.keptStepsCount, 205, "应精确保留前 5 步 + 最近 200 步");
      assert.equal(parsed.malformedLines, 7, "应计数 6 个中间畸形/非对象行 + 1 个尾部半截行");
      assert.equal(
        parsed.parentIdFromSystem,
        "conv-root-parent-001",
        "前 5 步中的 sender= 父会话关联不得在超大文件中丢失",
      );
      assert.ok(
        parsed.logs[0]?.detail.length !== undefined && parsed.logs[0].detail.length <= 4000,
        "100KB 文本在 logs detail 中应被裁剪控制内存",
      );
      assert.ok(elapsedMs < 3000, `解析耗时应可控 (<3000ms)，实际 ${elapsedMs.toFixed(1)}ms`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("并发 tool_calls 之间穿插 ERROR_MESSAGE 与 SYSTEM_MESSAGE 时 FIFO 配对不串位", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch01-fifo-"));
    try {
      const tPath = path.join(tmpDir, "transcript.jsonl");
      const lines = [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-08T08:00:00Z",
          content: "<USER_REQUEST>并发测试</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-08T08:00:01Z",
          tool_calls: [
            { id: "call-1", name: "read_file", args: { Path: JSON.stringify("a.ts") } },
            { id: "call-2", name: "run_command", args: { CommandLine: JSON.stringify("npm test") } },
            { id: "call-3", name: "invoke_subagent", args: { Role: JSON.stringify("Critic"), TypeName: "self" } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: "ERROR_MESSAGE",
          created_at: "2026-12-08T08:00:02Z",
          error: "穿插的错误提示 1",
        }),
        JSON.stringify({
          step_index: 3,
          type: "GENERIC",
          created_at: "2026-12-08T08:00:03Z",
          content: "Created At: 2026-12-08T08:00:01Z\nCompleted At: 2026-12-08T08:00:02Z\nok",
        }),
        JSON.stringify({
          step_index: 4,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-08T08:00:04Z",
          content: "<SYSTEM_MESSAGE>穿插的系统通知</SYSTEM_MESSAGE>",
        }),
        JSON.stringify({
          step_index: 5,
          type: "GENERIC",
          created_at: "2026-12-08T08:00:05Z",
          content: "Created At: 2026-12-08T08:00:01Z\nCompleted At: 2026-12-08T08:00:05Z\nCommand exited with code 1",
        }),
        JSON.stringify({
          step_index: 6,
          type: "ERROR_MESSAGE",
          created_at: "2026-12-08T08:00:06Z",
          error: "穿插的错误提示 2",
        }),
        JSON.stringify({
          step_index: 7,
          type: "GENERIC",
          created_at: "2026-12-08T08:00:07Z",
          content: 'Created At: 2026-12-08T08:00:01Z\nCompleted At: 2026-12-08T08:00:07Z\nCreated the following subagent: {"conversationId":"sub-fifo-999"}',
        }),
      ];

      fs.writeFileSync(tPath, lines.join("\n"), "utf8");
      const parsed = await parseTranscriptSources({ transcriptPath: tPath });

      assert.equal(parsed.toolTraces.length, 3);
      assert.equal(parsed.toolTraces[0]?.status, "DONE");
      assert.equal(parsed.toolTraces[0]?.durationMs, 1000);
      assert.equal(parsed.toolTraces[1]?.status, "ERROR");
      assert.equal(parsed.toolTraces[1]?.durationMs, 4000);
      assert.equal(parsed.toolTraces[2]?.status, "DONE");
      assert.equal(parsed.toolTraces[2]?.durationMs, 6000);
      assert.equal(parsed.subagentRefs[0]?.conversationId, "sub-fifo-999");
      assert.equal(parsed.subagentRefs[0]?.role, "Critic");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("回归探针：多层转义 args（4 层字符串及字符串形态 args）与超大文件头部 tool_calls 闭合不应失配", async () => {
    // 1. 验证 4 层嵌套 JSON 字符串参数应完整解包为对象
    const nested4 = JSON.stringify(
      JSON.stringify(JSON.stringify(JSON.stringify({ Role: "DeepCritic", TypeName: "self" }))),
    );
    const unwrapped = unwrapArgValue(nested4);
    assert.deepEqual(
      unwrapped,
      { Role: "DeepCritic", TypeName: "self" },
      "4 层转义 JSON 参数应能被安全解包还原为对象",
    );

    // 2. 验证前 5 步中的并发 tool_calls 在超大文件(>210步)中不应因第 6~7 步被裁剪而错配到尾部无关 GENERIC
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch01-head-close-"));
    try {
      const tPath = path.join(tmpDir, "transcript.jsonl");
      const lines: string[] = [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-08T08:00:00Z",
          content: "<USER_REQUEST>头部派发任务</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-08T08:00:01Z",
          content: "<SYSTEM_MESSAGE>[Message] sender=conv-parent-001 content=go</SYSTEM_MESSAGE>",
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-08T08:00:02Z",
          tool_calls: [
            { id: "head-c1", name: "run_command", args: { CommandLine: "echo 1" } },
            { id: "head-c2", name: "invoke_subagent", args: { Role: "HeadSub", TypeName: "self" } },
          ],
        }),
        JSON.stringify({
          step_index: 3,
          type: "GENERIC",
          created_at: "2026-12-08T08:00:03Z",
          content: "Created At: 2026-12-08T08:00:02Z\nCompleted At: 2026-12-08T08:00:03Z\nok1",
        }),
        JSON.stringify({
          step_index: 4,
          type: "ERROR_MESSAGE",
          created_at: "2026-12-08T08:00:04Z",
          error: "interleaved error",
        }),
        // 第 6 步（索引 5）：闭合 head-c2
        JSON.stringify({
          step_index: 5,
          type: "GENERIC",
          created_at: "2026-12-08T08:00:05Z",
          content: 'Created At: 2026-12-08T08:00:02Z\nCompleted At: 2026-12-08T08:00:05Z\nCreated the following subagent: {"conversationId":"sub-head-002"}',
        }),
      ];

      for (let i = 6; i < 260; i += 1) {
        lines.push(
          JSON.stringify({
            step_index: i,
            type: i % 2 === 0 ? "PLANNER_RESPONSE" : "GENERIC",
            created_at: new Date(
              Date.parse("2026-12-08T08:00:00Z") + i * 1000,
            ).toISOString(),
            content: `Step ${i}`,
          }),
        );
      }

      fs.writeFileSync(tPath, lines.join("\n"), "utf8");
      const parsed = await parseTranscriptSources({ transcriptPath: tPath });

      const headInvoke = parsed.toolTraces.find((t) => t.id === "head-c2");
      assert.equal(headInvoke?.status, "DONE", "头部 invoke_subagent 应正确闭合为 DONE 而非卡在 RUNNING");
      assert.ok(
        parsed.subagentRefs.some((r) => r.conversationId === "sub-head-002"),
        "即使超过 250 步，前 5 步发起的子代理创建引用不应丢失",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
