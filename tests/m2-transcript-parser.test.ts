import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  parseTranscriptDirectory,
  parseTranscriptSources,
  streamReadTranscriptFile,
  unwrapArgValue,
} from "../src/server/transcript-parser.ts";

const FIXTURES_BRAIN = path.resolve(
  import.meta.dirname,
  "fixtures",
  "brain",
);

describe("M2 双源 Transcript 解析器 (transcript-parser)", () => {
  it("unwrapArgValue 正确解包双层编码 JSON 字符串、数组与对象，且不破坏普通文本", () => {
    assert.equal(unwrapArgValue('"List files"'), "List files");
    assert.equal(unwrapArgValue('"\\"List files\\""'), "List files");
    assert.deepEqual(unwrapArgValue('["id-1","id-2"]'), ["id-1", "id-2"]);
    assert.deepEqual(unwrapArgValue('{"Role":"\\"Architect\\""}'), {
      Role: "Architect",
    });
    assert.equal(unwrapArgValue("plain text 123"), "plain text 123");
    assert.equal(unwrapArgValue("12345"), "12345");
  });

  it("融合双源日志：优先选用无 truncated_fields / 来自 transcript_full.jsonl 的条目并计数畸形行", async () => {
    const logsDir = path.join(
      FIXTURES_BRAIN,
      "root-conv-active",
      ".system_generated",
      "logs",
    );
    const parsed = await parseTranscriptDirectory(logsDir);

    assert.equal(parsed.malformedLines, 3);
    assert.equal(parsed.sourcesUsed.length, 2);

    // step_index 1 应使用 transcript_full.jsonl 中的未截断 content
    const outStep1 = parsed.logs.find(
      (l) => l.stepIndex === 1 && l.direction === "OUT",
    );
    assert.ok(outStep1);
    assert.match(outStep1.detail, /已完成配置文件核对，正在并行执行目录扫描与命令校验/);

    // USER_INPUT <USER_REQUEST> 提取完整
    const inStep0 = parsed.logs.find(
      (l) => l.stepIndex === 0 && l.direction === "IN",
    );
    assert.ok(inStep0);
    assert.match(inStep0.detail, /sk-proj-1234567890abcdef123456/);

    // Token 汇总
    assert.equal(parsed.tokens.input, 2000);
    assert.equal(parsed.tokens.output, 470);
    assert.equal(parsed.tokens.cacheRead, 1400);
    assert.equal(parsed.model, "gemini-2.5-pro");
  });

  it("并发 tool_calls 按 FIFO 队列配对 GENERIC（自动跳过 ERROR_MESSAGE），计算 durationMs 并提取 subagentRefs", async () => {
    const logsDir = path.join(
      FIXTURES_BRAIN,
      "root-conv-active",
      ".system_generated",
      "logs",
    );
    const parsed = await parseTranscriptDirectory(logsDir);

    // step 1 并发了 list_dir 与 run_command，中间 step 2 是 ERROR_MESSAGE，step 3/4 是 GENERIC
    assert.equal(parsed.toolTraces.length, 3);

    const tc1 = parsed.toolTraces[0];
    const tc2 = parsed.toolTraces[1];
    const tc3 = parsed.toolTraces[2];
    assert.ok(tc1 && tc2 && tc3);

    assert.equal(tc1.name, "list_dir");
    assert.equal(tc1.status, "DONE");
    assert.equal(tc1.durationMs, 1000);
    assert.match(tc1.argsSummary, /List files/);

    assert.equal(tc2.name, "run_command");
    assert.equal(tc2.status, "DONE");
    assert.equal(tc2.durationMs, 3000);

    assert.equal(tc3.name, "invoke_subagent");
    assert.equal(tc3.status, "DONE");
    assert.equal(tc3.durationMs, 1000);

    assert.equal(parsed.waitingForSubagent, true);
    assert.equal(parsed.subagentRefs.length, 1);
    assert.equal(parsed.subagentRefs[0]?.conversationId, "sub-arch-01");
    assert.equal(parsed.subagentRefs[0]?.role, "Project Architect");
    assert.equal(parsed.subagentRefs[0]?.typeName, "teamwork_architect");
  });

  it("支持仅 Created At 无 Completed At 的 RUNNING 工具态，以及 Command exited with code [1-9] 的 ERROR 识别", async () => {
    const logsDir = path.join(
      FIXTURES_BRAIN,
      "sub-arch-01",
      ".system_generated",
      "logs",
    );
    const parsed = await parseTranscriptDirectory(logsDir);

    assert.equal(parsed.parentIdFromSystem, "root-conv-active");
    assert.equal(parsed.hasRunningTool, true);
    assert.equal(parsed.toolTraces.length, 2);

    const errTrace = parsed.toolTraces[0];
    const runTrace = parsed.toolTraces[1];
    assert.ok(errTrace && runTrace);

    assert.equal(errTrace.name, "run_command");
    assert.equal(errTrace.status, "ERROR");
    assert.equal(errTrace.durationMs, 2000);
    assert.match(errTrace.error ?? "", /Command exited with code 2/);

    assert.equal(runTrace.name, "read_file");
    assert.equal(runTrace.status, "RUNNING");
    assert.equal(runTrace.finishedAt, null);
    assert.equal(runTrace.durationMs, null);
  });

  it("流式读取大文件（> 250 步）：始终保留前 5 步 + 最近 200 步，且长内容裁剪至 8192 字符", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-big-"));
    try {
      const bigFile = path.join(tmpDir, "transcript.jsonl");
      const lines: string[] = [];
      const hugeText = "A".repeat(12000);

      for (let i = 0; i < 260; i += 1) {
        if (i === 0) {
          lines.push(
            JSON.stringify({
              step_index: 0,
              type: "USER_INPUT",
              created_at: "2026-12-08T08:00:00Z",
              content: "<USER_REQUEST>\n头部初始任务绝不丢失\n</USER_REQUEST>",
            }),
          );
        } else if (i === 1) {
          lines.push(
            JSON.stringify({
              step_index: 1,
              type: "SYSTEM_MESSAGE",
              created_at: "2026-12-08T08:00:01Z",
              content:
                "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T08:00:01Z sender=parent-root-xyz content=头部系统消息\n</SYSTEM_MESSAGE>",
            }),
          );
        } else {
          lines.push(
            JSON.stringify({
              step_index: i,
              type: "PLANNER_RESPONSE",
              created_at: new Date(1765180800000 + i * 1000).toISOString(),
              content: i === 259 ? hugeText : `step-${i}`,
            }),
          );
        }
      }
      // 末尾附带一个截断残行
      lines.push('{"step_index":260,"type":"GENERIC","content":"half');
      await fsp.writeFile(bigFile, lines.join("\n"), "utf8");

      const streamRes = await streamReadTranscriptFile(bigFile);
      assert.equal(streamRes.totalStepsSeen, 260);
      assert.equal(streamRes.malformedLines, 1);
      // 保留前 5 步 (0..4) + 最近 200 步 (60..259) = 205 步
      assert.equal(streamRes.steps.length, 205);
      assert.equal(streamRes.steps[0]?.step_index, 0);
      assert.equal(streamRes.steps[4]?.step_index, 4);
      assert.equal(streamRes.steps[5]?.step_index, 60);
      assert.equal(streamRes.steps[streamRes.steps.length - 1]?.step_index, 259);

      const lastStep = streamRes.steps[streamRes.steps.length - 1];
      assert.ok((lastStep?.content?.length ?? 0) <= 8192);

      const parsed = await parseTranscriptSources({ transcriptPath: bigFile });
      assert.equal(parsed.parentIdFromSystem, "parent-root-xyz");
      assert.equal(parsed.keptStepsCount, 205);
      assert.match(parsed.logs[0]?.detail ?? "", /头部初始任务绝不丢失/);
      assert.match(parsed.latestInText, /头部系统消息/);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("支持 5+ 层深层 JSON 解包、DONE 缺 Completed At 不误判 RUNNING、跨窗头部闭合与断层队列清理", async () => {
    // 1. 5 层嵌套 JSON 字符串解包
    const deepEncoded = JSON.stringify(
      JSON.stringify(
        JSON.stringify(JSON.stringify(JSON.stringify("Deep Value"))),
      ),
    );
    assert.equal(unwrapArgValue(deepEncoded), "Deep Value");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tw-m2-gap-"));
    try {
      // 2. 大文件跨窗：第 3 步 (step_index=2) 发起 invoke_subagent，第 6 步 (step_index=5) 才闭合
      //    第 4 步 (step_index=3) 发起未闭合工具（跨越断层后应自动收敛为 DONE，不与尾部 GENERIC 错配）
      //    尾部步包含 DONE 缺 Completed At 的 GENERIC（不误判为 RUNNING）
      const file = path.join(tmpDir, "transcript.jsonl");
      const lines: string[] = [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-08T08:00:00Z",
          content: "<USER_REQUEST>\n启动任务\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-08T08:00:01Z",
          content: "准备派活",
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-08T08:00:02Z",
          tool_calls: [
            {
              id: "head-invoke",
              name: "invoke_subagent",
              args: { Role: '"Designer"', TypeName: '"teamwork_designer"' },
            },
          ],
        }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-08T08:00:03Z",
          tool_calls: [{ id: "orphan-tool", name: "list_dir", args: {} }],
        }),
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-08T08:00:04Z",
          content: "第 5 步纯文本",
        }),
        // step_index: 5 刚好落在 HEAD_STEPS_KEEP=5 之外，但它是 step 2 invoke_subagent 的闭合 GENERIC！
        JSON.stringify({
          step_index: 5,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-08T08:00:06Z",
          content:
            'Created At: 2026-12-08T16:00:02+08:00\nCompleted At: 2026-12-08T16:00:05+08:00\nCreated the following subagent:\n{\n  "conversationId": "sub-cross-window-99"\n}',
        }),
      ];

      for (let i = 6; i < 240; i += 1) {
        lines.push(
          JSON.stringify({
            step_index: i,
            type: "PLANNER_RESPONSE",
            created_at: new Date(1765180800000 + i * 1000).toISOString(),
            content: `mid-${i}`,
          }),
        );
      }

      // 尾部先有 step 240 发起工具，step 241 返回 GENERIC(status="DONE", 无 Completed At)
      lines.push(
        JSON.stringify({
          step_index: 240,
          type: "PLANNER_RESPONSE",
          created_at: new Date(1765180800000 + 240 * 1000).toISOString(),
          tool_calls: [{ id: "tail-read", name: "read_file", args: { Path: "a.ts" } }],
        }),
      );
      lines.push(
        JSON.stringify({
          step_index: 241,
          type: "GENERIC",
          status: "DONE",
          created_at: new Date(1765180800000 + 242 * 1000).toISOString(),
          content: "Created At: 2026-12-08T16:04:00+08:00\nfile content without Completed At",
        }),
      );

      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const parsed = await parseTranscriptSources({ transcriptPath: file });

      // 跨窗后 sub-cross-window-99 必须被完整保留，且包含 Role/TypeName
      assert.ok(
        parsed.subagentRefs.some(
          (r) =>
            r.conversationId === "sub-cross-window-99" &&
            r.role === "Designer" &&
            r.typeName === "teamwork_designer",
        ),
      );

      // 头部发起的 invoke_subagent 已被步 5 真实闭合为 DONE（3000ms）
      const headInvokeTrace = parsed.toolTraces.find((t) => t.id === "head-invoke");
      assert.equal(headInvokeTrace?.status, "DONE");
      assert.equal(headInvokeTrace?.durationMs, 3000);

      // 断层前的 orphan-tool 应在步号跳跃处安全收敛，且未与尾部 step 241 错配
      const orphanTrace = parsed.toolTraces.find((t) => t.id === "orphan-tool");
      assert.equal(orphanTrace?.status, "DONE");

      // 尾部 step 241 status=DONE 缺 Completed At 不误判为 RUNNING，且 hasRunningTool === false
      const tailTrace = parsed.toolTraces.find((t) => t.id === "tail-read");
      assert.equal(tailTrace?.status, "DONE");
      assert.ok(tailTrace?.finishedAt !== null);
      assert.equal(parsed.hasRunningTool, false);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
