import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { redactSnapshot, redactText } from "../../src/shared/redactor.ts";
import type { OfficeSnapshot } from "../../src/shared/types.ts";

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === "object") {
    Object.freeze(obj);
    for (const val of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(val);
    }
  }
  return obj;
}

describe("Challenge 04: 脱敏对抗边界探针", () => {
  it("多行 PEM 私钥块（RSA/EC/OPENSSH 多段并存）与不可变深冻结快照保护", () => {
    const begin = "-----BEGIN";
    const end = "-----END";
    const multiPem = [
      "Header text",
      `${begin} RSA PRIVATE KEY-----`,
      "MIIEowIBAAKCAQEAv1234567890",
      "abcdef==",
      `${end} RSA PRIVATE KEY-----`,
      "Middle text",
      `${begin} OPENSSH PRIVATE KEY-----`,
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=",
      `${end} OPENSSH PRIVATE KEY-----`,
      "Footer text",
    ].join("\n");

    const redactedPem = redactText(multiPem, true);
    assert.equal(redactedPem.includes("MIIEowIBAAKCAQEAv1234567890"), false);
    assert.equal(redactedPem.includes("b3BlbnNzaC1rZXktdjEAAAAABG5vbmU="), false);
    assert.equal(
      redactedPem,
      "Header text\n[REDACTED_PRIVATE_KEY]\nMiddle text\n[REDACTED_PRIVATE_KEY]\nFooter text",
    );

    const original: OfficeSnapshot = {
      schemaVersion: 1,
      generatedAt: 1733640000000,
      mode: "live",
      redacted: false,
      activeSession: {
        rootId: "root-1",
        title: "检查 C:\\Users\\alice\\repo\\app.ts",
        workspaceName: "D:\\Google Antigravity\\ai-office-share",
        agentCount: 1,
        activeCount: 1,
        lastActiveAt: 1733640000000,
        source: "live",
      },
      sessions: [
        {
          rootId: "root-1",
          title: "检查 C:\\Users\\alice\\repo\\app.ts",
          workspaceName: "D:\\Google Antigravity\\ai-office-share",
          agentCount: 1,
          activeCount: 1,
          lastActiveAt: 1733640000000,
          source: "live",
        },
      ],
      agents: [
        {
          id: "root-1",
          parentId: null,
          rootId: "root-1",
          role: "主控 /home/alice/key",
          typeName: "orchestrator",
          isRoot: true,
          state: "WORKING",
          logicalActive: true,
          seatedAtDesk: true,
          deskIndex: 0,
          loungeSpot: null,
          loungeSlot: 0,
          lastWokeAt: null,
          model: "claude-sonnet",
          tokens: { input: 10, output: 20, cacheRead: 0 },
          lastActiveAt: 1733640000000,
          bubble: {
            mode: "work",
            inText: "Bearer secret_token_123456",
            toolText: "read_file C:\\Users\\alice\\secret.env",
            outText: "已完成",
            loungeText: "",
          },
          logs: [
            {
              stepIndex: 0,
              timestamp: 1733640000000,
              direction: "IN",
              summary: "密钥 sk-ant-abcdefghijklmnop1234",
              detail: "https://user:pass123@example.com/api?token=xyz999",
              toolName: "read_file",
            },
          ],
          toolTraces: [
            {
              id: "t1",
              name: "read_file",
              argsSummary: "C:\\Users\\alice\\secret.env",
              status: "DONE",
              startedAt: 1733640000000,
              finishedAt: 1733640001000,
              durationMs: 1000,
              error: "failed at /Users/alice/secret.env",
            },
          ],
        },
      ],
      deskCount: 1,
    };

    const snapshotJsonBefore = JSON.stringify(original);
    deepFreeze(original);

    const redacted = redactSnapshot(original, true);
    assert.equal(redacted.redacted, true);
    assert.equal(original.redacted, false, "原冻结快照不得被原地修改");
    assert.equal(JSON.stringify(original), snapshotJsonBefore, "深冻结对象内容应保持 100% 不变");
    assert.notEqual(redacted, original);
    assert.equal(redacted.agents[0]?.logs[0]?.summary.includes("sk-ant-"), false);
  });

  it("回归探针：含中文/括号的 Windows 路径（如 C:\\Users\\张三\\... 与 Program Files (x86)）不得泄露中间目录名或截断残留", () => {
    const cnQuoted = '路径 "C:\\Users\\张三\\Desktop\\secret.txt" 完成';
    const outCn = redactText(cnQuoted, true);
    assert.equal(
      outCn,
      '路径 "[PATH]/secret.txt" 完成',
      `带引号含中文目录的 Windows 路径应整体脱敏为 [PATH]/secret.txt，实际=${outCn}`,
    );

    const parensPath = "路径 C:\\Program Files (x86)\\MyApp\\secret.txt 完成";
    const outParens = redactText(parensPath, true);
    assert.equal(
      outParens,
      "路径 [PATH]/secret.txt 完成",
      `含 (x86) 的 Windows 路径不应在括号处截断泄露，实际=${outParens}`,
    );
  });

  it("回归探针：裸 Windows 路径后紧跟英文参数/短语不应被合并进 basename，且混合 URL query secret 不得吞噬公开参数或遗漏 refresh_token", () => {
    const bareWithEnglish = "Running C:\\Users\\alice\\project\\file.ts on branch main";
    const outEng = redactText(bareWithEnglish, true);
    assert.equal(
      outEng,
      "Running [PATH]/file.ts on branch main",
      `裸路径后的英文短语不应导致整句被当成 basename（若路径本身是目录名会泄露），实际=${outEng}`,
    );

    const bareDirWithEnglish = "Checking C:\\Users\\alice\\secret_project on branch main";
    const outDirEng = redactText(bareDirWithEnglish, true);
    assert.equal(
      outDirEng,
      "Checking [PATH]/secret_project on branch main",
    );

    const mixedQuery =
      "URL https://api.example.com/cb?client_secret=mysecret123&public_id=456&page=2 ok";
    const outMixed = redactText(mixedQuery, true);
    assert.equal(
      outMixed,
      "URL https://api.example.com/cb?client_secret=[REDACTED_PARAM]&public_id=456&page=2 ok",
      `URL 中的 client_secret 脱敏不得吞噬后续公开查询参数 &public_id=456&page=2，实际=${outMixed}`,
    );

    const refreshQuery =
      "URL https://api.example.com/cb?refresh_token=rft_secret_123456&ok=1";
    const outRefresh = redactText(refreshQuery, true);
    assert.equal(
      outRefresh.includes("rft_secret_123456"),
      false,
      `URL 中的 refresh_token 必须被脱敏，实际=${outRefresh}`,
    );
  });
});
