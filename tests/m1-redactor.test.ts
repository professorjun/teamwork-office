import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getDemoSnapshotAtStep } from "../src/shared/demo-scenarios.ts";
import { redactSnapshot, redactText } from "../src/shared/redactor.ts";

describe("M1 隐私脱敏器 (redactText & redactSnapshot)", () => {
  it("当 enabled === false 时原样返回文本与快照", () => {
    const raw =
      "在 d:\\Google Antigravity\\ai-office-share 使用 sk-demo-1234567890abcdef123456";
    assert.equal(redactText(raw, false), raw);

    const snapshot = getDemoSnapshotAtStep(0, { redact: false });
    const unredacted = redactSnapshot(snapshot, false);
    assert.equal(unredacted, snapshot);
    assert.equal(unredacted.redacted, false);
  });

  it("Windows 裸路径（含单个空格目录名）后紧跟中文或命令行参数时绝不吞噬后续正文", () => {
    const input =
      "在 d:\\Google Antigravity\\ai-office-share 中检查 --mode=fast";
    const result = redactText(input, true);
    assert.equal(
      result,
      "在 [PATH]/ai-office-share 中检查 --mode=fast",
    );

    const withComma =
      "请核验 C:\\Program Files\\My App\\src\\index.ts，然后运行 --watch";
    assert.equal(
      redactText(withComma, true),
      "请核验 [PATH]/index.ts，然后运行 --watch",
    );

    const withEnglishSuffix =
      "Check d:\\Google Antigravity\\ai-office-share in workspace --mode=fast";
    assert.equal(
      redactText(withEnglishSuffix, true),
      "Check [PATH]/ai-office-share in workspace --mode=fast",
    );
  });

  it("支持带引号 Windows 路径（含中文目录）、带括号路径 (x86)、带空格句子引号防御、file:/// URI 与 POSIX 路径", () => {
    assert.equal(
      redactText('打开 "d:\\Google Antigravity\\ai-office-share"', true),
      '打开 "[PATH]/ai-office-share"',
    );
    assert.equal(
      redactText('路径 "C:\\Users\\张三\\Desktop\\secret.txt" 完成', true),
      '路径 "[PATH]/secret.txt" 完成',
    );
    assert.equal(
      redactText("路径 C:\\Users\\张三\\Desktop\\secret.txt 完成", true),
      "路径 [PATH]/secret.txt 完成",
    );
    assert.equal(
      redactText("路径 C:\\Program Files (x86)\\MyApp\\secret.txt 完成", true),
      "路径 [PATH]/secret.txt 完成",
    );
    assert.equal(
      redactText("查看 (C:\\Users\\alice\\app.ts)", true),
      "查看 ([PATH]/app.ts)",
    );
    assert.equal(
      redactText(
        '"d:\\Google Antigravity\\ai-office-share 中检查 --mode=fast"',
        true,
      ),
      '"[PATH]/ai-office-share 中检查 --mode=fast"',
    );
    assert.equal(
      redactText(
        "资源 file:///d:/Google%20Antigravity/ai-office-share/index.html 已就绪",
        true,
      ),
      "资源 file:///[PATH]/index.html 已就绪",
    );
    assert.equal(
      redactText(
        "检查 ~/.gemini/config/plugins 与 /Users/alice/.gemini/antigravity/brain/abc123",
        true,
      ),
      "检查 [PATH]/plugins 与 [PATH]/abc123",
    );
    // 不误伤 URL 路径段
    assert.equal(
      redactText("文档地址 https://example.com/home/user/guide?page=1", true),
      "文档地址 https://example.com/home/user/guide?page=1",
    );
  });

  it("完整遮蔽 PEM 私钥块、URL 凭据与混合敏感查询参数（不吞噬公开参数）", () => {
    const begin = "-----BEGIN";
    const end = "-----END";
    const pem = [
      `${begin} RSA PRIVATE KEY-----`,
      "MIIEowIBAAKCAQEAv1234567890abcdef",
      "xyz9876543210",
      `${end} RSA PRIVATE KEY-----`,
    ].join("\n");
    assert.equal(redactText(`密钥:\n${pem}\n结束`, true), "密钥:\n[REDACTED_PRIVATE_KEY]\n结束");

    const url =
      "https://admin:s3cr3tPass@api.example.com/v1/query?page=2&token=abc123xyz&api_key=key_999&csrf=tok_777";
    assert.equal(
      redactText(url, true),
      "https://[REDACTED_CRED]@api.example.com/v1/query?page=2&token=[REDACTED_PARAM]&api_key=[REDACTED_PARAM]&csrf=[REDACTED_PARAM]",
    );

    const mixedUrl =
      "URL https://api.example.com/cb?client_secret=mysecret123&public_id=456&refresh_token=rft_987654&page=2 ok";
    assert.equal(
      redactText(mixedUrl, true),
      "URL https://api.example.com/cb?client_secret=[REDACTED_PARAM]&public_id=456&refresh_token=[REDACTED_PARAM]&page=2 ok",
    );
  });

  it("完整遮蔽各类 API Key、Bearer 与 JWT Token", () => {
    const keys = [
      ["sk-proj-", "abcdefghijklmnopqrstuvwxyz123456"].join(""),
      ["sk-demo-", "1234567890abcdef123456"].join(""),
      ["AIzaSy", "DaGmWKa4JsXZ-HjGw7ISLn_3namBG67"].join(""),
      ["ghp_", "1234567890abcdefghij1234567890ab"].join(""),
      ["github_pat_", "11ABCDEFG0123456789_xyz987654321"].join(""),
      ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
      ["xoxb-", "1234567890-1234567890-abcdefgh"].join(""),
    ];
    for (const k of keys) {
      assert.equal(redactText(`key=${k}`, true), "key=[REDACTED_KEY]");
    }

    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    assert.equal(
      redactText(`Authorization: Bearer ${jwt}`, true),
      "Authorization: Bearer [REDACTED_TOKEN]",
    );
    assert.equal(redactText(`token ${jwt}`, true), "token [REDACTED_JWT]");
  });

  it("完整遮蔽环境变量、JSON 引号键值与 Antigravity/Codeium CSRF Header 密钥，且不误伤普通字段", () => {
    const text = [
      "OPENAI_API_KEY=plainsecret123",
      'DB_PASSWORD="my_db_password_99"',
      '{"api_key":"secret123456","x-antigravity-csrf-token":"tok123456","OPENAI_API_KEY":"env_secret_88","author":"zhangsan"}',
      "x-antigravity-csrf-token: csrf_value_123456",
      "X-Codeium-CSRF-Token: codeium_csrf_987654",
      "keyword: ordinaryword",
      "author: zhangsan",
    ].join("\n");

    const redacted = redactText(text, true);
    assert.match(redacted, /OPENAI_API_KEY=\[REDACTED_SECRET\]/);
    assert.match(redacted, /DB_PASSWORD="\[REDACTED_SECRET\]"/);
    assert.ok(
      redacted.includes(
        '{"api_key":"[REDACTED_SECRET]","x-antigravity-csrf-token":"[REDACTED_SECRET]","OPENAI_API_KEY":"[REDACTED_SECRET]","author":"zhangsan"}',
      ),
    );
    assert.match(redacted, /x-antigravity-csrf-token: \[REDACTED_SECRET\]/);
    assert.match(redacted, /X-Codeium-CSRF-Token: \[REDACTED_SECRET\]/);
    assert.match(redacted, /keyword: ordinaryword/);
    assert.match(redacted, /author: zhangsan/);
  });

  it("redactSnapshot 执行不可变深拷贝脱敏，绝不修改原对象", () => {
    const original = getDemoSnapshotAtStep(0, { redact: false });
    const originalWorkspace = original.activeSession?.workspaceName;
    const originalBubbleIn = original.agents[0]?.bubble.inText;
    const originalBubbleTool = original.agents[0]?.bubble.toolText;
    const originalDetail = original.agents[0]?.logs[0]?.detail;

    const redacted = redactSnapshot(original, true);

    assert.notEqual(redacted, original);
    assert.equal(redacted.redacted, true);
    assert.equal(original.redacted, false);
    assert.equal(original.activeSession?.workspaceName, originalWorkspace);
    assert.equal(original.agents[0]?.bubble.inText, originalBubbleIn);
    assert.equal(original.agents[0]?.bubble.toolText, originalBubbleTool);
    assert.equal(original.agents[0]?.logs[0]?.detail, originalDetail);

    assert.equal(redacted.activeSession?.workspaceName, "[PATH]/ai-office-share");
    assert.equal(redacted.agents[0]?.bubble.inText, "检查 [PATH]/ai-office-share");
    assert.equal(redacted.agents[0]?.bubble.toolText, "凭证 [REDACTED_KEY]");
    assert.ok(!JSON.stringify(redacted).includes("sk-demo-1234567890abcdef123456"));
    assert.ok(!JSON.stringify(redacted).includes("Google Antigravity"));
  });
});
