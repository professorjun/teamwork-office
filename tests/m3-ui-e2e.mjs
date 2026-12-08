import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const UI_HTML_PATH = path.join(ROOT_DIR, "dist", "ui", "index.html");

function findBrowserExecutable() {
  const candidates = [
    process.env.E2E_BROWSER_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return p;
    }
  }
  throw new Error(
    "未找到可用的无头浏览器 (msedge.exe / chrome.exe)，可通过 E2E_BROWSER_PATH 指定。",
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
  }

  async connect() {
    this.ws = new globalThis.WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(new Error(`CDP WebSocket 连接失败: ${err?.message ?? err}`));
      };
      const cleanup = () => {
        this.ws.removeEventListener("open", onOpen);
        this.ws.removeEventListener("error", onError);
      };
      this.ws.addEventListener("open", onOpen);
      this.ws.addEventListener("error", onError);
    });

    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === "number") {
        const waiter = this.pending.get(msg.id);
        if (waiter) {
          this.pending.delete(msg.id);
          if (msg.error) {
            waiter.reject(new Error(`CDP ${waiter.method} 失败: ${msg.error.message}`));
          } else {
            waiter.resolve(msg.result ?? {});
          }
        }
      } else if (typeof msg.method === "string") {
        const list = this.eventHandlers.get(msg.method);
        if (list) {
          for (const fn of list) {
            fn(msg.params ?? {});
          }
        }
      }
    });
  }

  on(method, handler) {
    if (!this.eventHandlers.has(method)) {
      this.eventHandlers.set(method, []);
    }
    this.eventHandlers.get(method).push(handler);
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate 异常: ${res.exceptionDetails.text ?? ""} ${JSON.stringify(res.exceptionDetails.exception ?? {})}`,
      );
    }
    return res.result?.value;
  }

  async waitFor(predicateExpr, timeoutMs = 6000, intervalMs = 80) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await this.evaluate(predicateExpr);
      if (val) {
        return val;
      }
      await sleep(intervalMs);
    }
    throw new Error(`等待条件超时 (${timeoutMs}ms): ${predicateExpr}`);
  }

  async clickPoint(x, y) {
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
  }

  async captureScreenshot(filePath) {
    const res = await this.send("Page.captureScreenshot", {
      format: "png",
    });
    fs.writeFileSync(filePath, Buffer.from(res.data, "base64"));
  }

  close() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

async function launchBrowserAndConnect(userDataDir) {
  const exe = findBrowserExecutable();
  const proc = spawn(
    exe,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const browserWsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = "";
    const timer = setTimeout(() => {
      reject(new Error(`浏览器启动超时，stderr:\n${stderrBuf}`));
    }, 15000);

    const onData = (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s\r\n]+)/);
      if (m) {
        clearTimeout(timer);
        proc.stderr.off("data", onData);
        resolve(m[1]);
      }
    };
    proc.stderr.on("data", onData);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`浏览器提前退出 (code=${code})，stderr:\n${stderrBuf}`));
    });
  });

  const urlObj = new URL(browserWsUrl);
  const targetsRes = await fetch(`http://127.0.0.1:${urlObj.port}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === "page") ?? targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error("未找到可用的 Page CDP target");
  }

  const client = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await client.connect();
  return { proc, client };
}

async function runHostIframeHandshakeTest(client) {
  const htmlContent = fs.readFileSync(UI_HTML_PATH, "utf8");
  const server = http.createServer((req, res) => {
    if (req.url === "/ui.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlContent);
      return;
    }
    const hostPage = `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8" /><title>Mock Antigravity Host</title></head>
<body style="margin:0;padding:0;">
  <iframe id="app-frame" src="/ui.html" style="width:100vw;height:100vh;border:0;"></iframe>
  <script>
    window.__HOST_EVENTS__ = [];
    window.__HOST_TOOL_CALLS__ = [];
    const frame = document.getElementById("app-frame");
    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;
      window.__HOST_EVENTS__.push(msg.method || ("resp:" + msg.id));
      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2025-11-25",
            hostInfo: { name: "mock-antigravity", version: "1.0.0" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "light" }
          }
        }, "*");
      } else if (msg.method === "tools/call") {
        const name = msg.params?.name;
        window.__HOST_TOOL_CALLS__.push({ name, arguments: msg.params?.arguments || {} });
        if (name === "teamwork_get_snapshot") {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: "ok" }],
              structuredContent: {
                schemaVersion: 1,
                generatedAt: Date.now(),
                mode: "live",
                redacted: false,
                preferences: {
                  redact: true,
                  demoMode: false,
                  themeOverride: "dark",
                  selectedRootId: "host-root-1"
                },
                activeSession: {
                  rootId: "host-root-1",
                  title: "Mock 宿主实时协同会话",
                  workspaceName: "ai-office-share",
                  agentCount: 2,
                  activeCount: 1,
                  lastActiveAt: Date.now(),
                  source: "live"
                },
                sessions: [{
                  rootId: "host-root-1",
                  title: "Mock 宿主实时协同会话",
                  workspaceName: "ai-office-share",
                  agentCount: 2,
                  activeCount: 1,
                  lastActiveAt: Date.now(),
                  source: "live"
                }],
                deskCount: 1,
                agents: [
                  {
                    id: "host-root-1",
                    parentId: null,
                    rootId: "host-root-1",
                    role: "宿主主控",
                    typeName: "orchestrator",
                    isRoot: true,
                    state: "WORKING",
                    logicalActive: true,
                    seatedAtDesk: true,
                    deskIndex: 0,
                    loungeSpot: null,
                    loungeSlot: 0,
                    lastWokeAt: null,
                    model: "gemini-2.5-pro",
                    tokens: { input: 500, output: 200, cacheRead: 100 },
                    lastActiveAt: Date.now(),
                    bubble: {
                      mode: "work",
                      inText: "来自 Mock 宿主的任务",
                      toolText: "read_file",
                      outText: "正在响应宿主直连数据",
                      loungeText: ""
                    },
                    logs: [],
                    toolTraces: []
                  },
                  {
                    id: "host-sub-1",
                    parentId: "host-root-1",
                    rootId: "host-root-1",
                    role: "宿主子代理",
                    typeName: "worker",
                    isRoot: false,
                    state: "LOUNGING",
                    logicalActive: false,
                    seatedAtDesk: false,
                    deskIndex: null,
                    loungeSpot: "coffee_machine",
                    loungeSlot: 0,
                    lastWokeAt: null,
                    model: "gemini-2.5-flash",
                    tokens: { input: 300, output: 120, cacheRead: 0 },
                    lastActiveAt: Date.now(),
                    bubble: {
                      mode: "lounge",
                      inText: "已完成子任务",
                      toolText: "Stop",
                      outText: "茶水间咖啡休息中",
                      loungeText: "Mock 宿主茶水间摸鱼中 ☕"
                    },
                    logs: [],
                    toolTraces: []
                  }
                ]
              }
            }
          }, "*");
        } else {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: "ok" }] }
          }, "*");
        }
      }
    });
  </script>
</body>
</html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(hostPage);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  try {
    await client.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await client.waitFor(
      `window.__HOST_EVENTS__ && window.__HOST_EVENTS__.includes("ui/initialize") && window.__HOST_EVENTS__.includes("tools/call")`,
      8000,
    );

    const frameCheck = await client.waitFor(`(() => {
      const f = document.getElementById("app-frame");
      if (!f || !f.contentWindow) return null;
      const doc = f.contentDocument;
      const dbg = f.contentWindow.__TEAMWORK_UI_DEBUG__;
      const pill = doc?.getElementById("bridge-mode-pill")?.textContent;
      const badge = doc?.getElementById("status-badge")?.textContent;
      const redactPressed = doc?.getElementById("btn-redact-toggle")?.getAttribute("aria-pressed");
      const demoPressed = doc?.getElementById("btn-demo-toggle")?.getAttribute("aria-pressed");
      const demoBarHidden = doc?.getElementById("demo-bar")?.classList.contains("hidden");
      const themeText = doc?.getElementById("btn-theme-toggle")?.textContent;
      if (pill !== "宿主直连" || !dbg || dbg.renderedDeskCount !== 1 || redactPressed !== "true") return null;
      return {
        pill,
        badge,
        theme: dbg.theme,
        renderedDeskCount: dbg.renderedDeskCount,
        seatedCount: dbg.seatedCount,
        redactPressed,
        demoPressed,
        demoBarHidden,
        themeText
      };
    })()`, 8000);

    assert.equal(frameCheck.pill, "宿主直连");
    assert.equal(frameCheck.theme, "dark");
    assert.equal(frameCheck.redactPressed, "true");
    assert.equal(frameCheck.demoPressed, "false");
    assert.equal(frameCheck.demoBarHidden, true);
    assert.equal(frameCheck.themeText, "主题：深夜加班");
    assert.equal(frameCheck.renderedDeskCount, 1);
    assert.equal(frameCheck.seatedCount, 1);
    assert.match(frameCheck.badge, /工作中 1 \/ 摸鱼中 1 \/ 工位数 1/);

    // 等待第二轮轮询发出，确认 bridge.updateQueryOptions 已同步接收到的偏好参数
    const secondPollArgs = await client.waitFor(`(() => {
      const calls = (window.__HOST_TOOL_CALLS__ || []).filter(c => c.name === "teamwork_get_snapshot");
      return calls.length >= 2 ? calls[1].arguments : null;
    })()`, 5000);
    assert.equal(secondPollArgs.redact, true);
    assert.equal(secondPollArgs.demoMode, false);
  } finally {
    server.close();
  }
}

async function main() {
  if (!fs.existsSync(UI_HTML_PATH)) {
    throw new Error(`找不到构建产物 ${UI_HTML_PATH}，请先运行 npm run build`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "teamwork-e2e-"));
  const screenshotDir = process.env.E2E_SCREENSHOT_DIR
    ? path.resolve(process.env.E2E_SCREENSHOT_DIR)
    : path.join(tmpDir, "screenshots");
  fs.mkdirSync(screenshotDir, { recursive: true });

  const userDataDir = path.join(tmpDir, "browser-profile");
  fs.mkdirSync(userDataDir, { recursive: true });

  const { proc, client } = await launchBrowserAndConnect(userDataDir);
  const consoleErrors = [];
  const pageExceptions = [];
  const externalNetworkRequests = [];

  try {
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Network.enable");

    client.on("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        const text = (params.args ?? [])
          .map((a) => a.value ?? a.description ?? "")
          .join(" ");
        consoleErrors.push(text);
      }
    });

    client.on("Runtime.exceptionThrown", (params) => {
      pageExceptions.push(JSON.stringify(params.exceptionDetails));
    });

    client.on("Network.requestWillBeSent", (params) => {
      const url = params.request?.url ?? "";
      if (/^https?:\/\//i.test(url) && !url.startsWith("http://127.0.0.1:")) {
        externalNetworkRequests.push(url);
      }
    });

    // 1. 宽屏 (1280x800) 启动离线单文件 UI
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const fileUrl = pathToFileURL(UI_HTML_PATH).href;
    await client.send("Page.navigate", { url: fileUrl });

    await client.waitFor(
      `window.__TEAMWORK_UI_DEBUG__ && window.__TEAMWORK_UI_DEBUG__.renderedDeskCount === 1`,
    );

    // 验证第 1 幕工位数 = 1，点击主控 Agent 验证脱敏前后的变化
    let dbg = await client.evaluate(`window.__TEAMWORK_UI_DEBUG__`);
    assert.equal(dbg.layoutMode, "global");
    assert.equal(dbg.renderedDeskCount, 1);
    assert.equal(dbg.seatedCount, 1);

    const rootRect = dbg.agentScreenRects[0];
    assert.ok(rootRect, "第 1 幕必须包含主控 Agent 屏幕坐标");
    const canvasBox = await client.evaluate(
      `(() => { const r = document.getElementById("office-canvas").getBoundingClientRect(); return { left: r.left, top: r.top }; })()`,
    );
    await client.clickPoint(
      canvasBox.left + rootRect.centerX,
      canvasBox.top + rootRect.centerY,
    );

    await client.waitFor(
      `document.getElementById("detail-drawer").classList.contains("open")`,
    );
    const unredactedDrawerHtml = await client.evaluate(
      `document.getElementById("detail-drawer").innerText`,
    );
    assert.match(unredactedDrawerHtml, /ai-office-share/);
    assert.match(unredactedDrawerHtml, /sk-demo-1234567890abcdef123456/);

    // 开启隐私脱敏开关，验证立即遮蔽路径与密钥
    await client.evaluate(`document.getElementById("btn-redact-toggle").click()`);
    await sleep(150);
    const redactedDrawerText = await client.evaluate(
      `document.getElementById("detail-drawer").innerText`,
    );
    assert.equal(
      redactedDrawerText.includes("d:\\Google Antigravity\\ai-office-share"),
      false,
      "开启隐私脱敏后不得泄露原始 Windows 路径",
    );
    assert.equal(
      redactedDrawerText.includes("sk-demo-1234567890abcdef123456"),
      false,
      "开启隐私脱敏后不得泄露测试密钥",
    );
    assert.match(redactedDrawerText, /\[PATH\]\/ai-office-share/);
    await client.captureScreenshot(
      path.join(screenshotDir, "01-wide-redacted-drawer.png"),
    );

    // 关闭详情抽屉与脱敏开关，推进第 2 幕 (4 桌)
    await client.evaluate(
      `document.querySelector('[data-action="close-drawer"]').click()`,
    );
    await client.evaluate(`document.getElementById("btn-redact-toggle").click()`);
    await client.evaluate(`document.getElementById("btn-demo-next").click()`);
    await client.waitFor(
      `window.__TEAMWORK_UI_DEBUG__.renderedDeskCount === 4 && window.__TEAMWORK_UI_DEBUG__.seatedCount === 4`,
    );
    dbg = await client.evaluate(`window.__TEAMWORK_UI_DEBUG__`);
    assert.equal(dbg.renderedDeskCount, 4);
    assert.equal(dbg.seatedCount, 4);
    await client.captureScreenshot(
      path.join(screenshotDir, "02-wide-day-step2-4desks.png"),
    );

    // 点击第 2 个智能体躯干，检验详情抽屉工具耗时展示
    const archRect = dbg.agentScreenRects.find((a) => a.role === "架构师");
    assert.ok(archRect, "第 2 幕应能定位到架构师躯干坐标");
    const canvasBox2 = await client.evaluate(
      `(() => { const r = document.getElementById("office-canvas").getBoundingClientRect(); return { left: r.left, top: r.top }; })()`,
    );
    await client.clickPoint(
      canvasBox2.left + archRect.centerX,
      canvasBox2.top + archRect.centerY,
    );
    await client.waitFor(
      `document.getElementById("detail-drawer").classList.contains("open")`,
    );
    await sleep(260);
    const archDrawerText = await client.evaluate(
      `document.getElementById("detail-drawer").innerText`,
    );
    assert.match(archDrawerText, /架构师/);
    assert.match(archDrawerText, /550ms/);
    await client.captureScreenshot(
      path.join(screenshotDir, "03-wide-step2-drawer-traces.png"),
    );
    await client.evaluate(
      `document.querySelector('[data-action="close-drawer"]').click()`,
    );

    // 推进第 3 幕 (4->3 桌，架构师去茶水间咖啡机)
    await client.evaluate(`document.getElementById("btn-demo-next").click()`);
    await client.waitFor(
      `window.__TEAMWORK_UI_DEBUG__.renderedDeskCount === 3 && window.__TEAMWORK_UI_DEBUG__.seatedCount === 3`,
    );

    // 推进第 4 幕 (3->2 桌，像素师去花园林荫道)
    await client.evaluate(`document.getElementById("btn-demo-next").click()`);
    await client.waitFor(
      `window.__TEAMWORK_UI_DEBUG__.renderedDeskCount === 2 && window.__TEAMWORK_UI_DEBUG__.seatedCount === 2`,
    );

    // 推进第 5 幕 (全员摸鱼，0 桌无空桌)，等待全部角色走入茶水间与花园各点位
    await client.evaluate(`document.getElementById("btn-demo-next").click()`);
    await client.waitFor(
      `window.__TEAMWORK_UI_DEBUG__.renderedDeskCount === 0 && window.__TEAMWORK_UI_DEBUG__.seatedCount === 0 && window.__TEAMWORK_UI_DEBUG__.agentScreenRects.every(a => a.visualPhase === "lounge")`,
      7000,
    );
    await sleep(150);
    await client.captureScreenshot(
      path.join(screenshotDir, "04-wide-step5-0desks-lounge.png"),
    );

    // 推进第 6 幕：先验证跑回途中有 returningCount > 0 时绝不提前画出空桌
    await client.evaluate(`document.getElementById("btn-demo-next").click()`);
    const midWake = await client.evaluate(`window.__TEAMWORK_UI_DEBUG__`);
    assert.equal(
      midWake.renderedDeskCount,
      midWake.seatedCount,
      "唤醒小跑途中 renderedDeskCount 必须严格等于 seatedCount，绝不提前画空桌",
    );

    // 等待小跑抵达工位坐下瞬间展开 2 桌，且顶栏徽标同帧同步为 工位数 2
    await client.waitFor(
      `window.__TEAMWORK_UI_DEBUG__.returningCount === 0 && window.__TEAMWORK_UI_DEBUG__.renderedDeskCount === 2 && /工位数 2/.test(document.getElementById("status-badge").textContent || "")`,
      6000,
    );
    dbg = await client.evaluate(`window.__TEAMWORK_UI_DEBUG__`);
    assert.equal(dbg.renderedDeskCount, 2);
    assert.equal(dbg.seatedCount, 2);
    await sleep(150);
    await client.captureScreenshot(
      path.join(screenshotDir, "05-wide-step6-woke-2desks.png"),
    );

    // 2. 通过模拟宿主 postMessage 验证明/暗主题切换
    await client.evaluate(`window.postMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { theme: "dark" }
    }, "*")`);
    await client.waitFor(
      `document.documentElement.getAttribute("data-theme") === "dark" && window.__TEAMWORK_UI_DEBUG__.theme === "dark"`,
    );
    await sleep(120);
    await client.captureScreenshot(
      path.join(screenshotDir, "06-wide-dark-theme.png"),
    );

    // 切回白天主题
    await client.evaluate(`window.postMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { theme: "light" }
    }, "*")`);
    await client.waitFor(
      `document.documentElement.getAttribute("data-theme") === "light" && window.__TEAMWORK_UI_DEBUG__.theme === "light"`,
    );

    // 3. 窄屏 (380x720) aux_pane 响应式布局与纵向滚动校验
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 380,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });
    // 跳转到第 2 幕 (4 桌)
    await client.evaluate(`(() => {
      document.getElementById("btn-demo-next").click();
      document.getElementById("btn-demo-next").click();
    })()`);
    await client.waitFor(
      `window.__TEAMWORK_UI_DEBUG__.layoutMode === "aux_pane" && window.__TEAMWORK_UI_DEBUG__.renderedDeskCount === 4`,
      6000,
    );
    const narrowInfo = await client.evaluate(`(() => {
      const sc = document.getElementById("canvas-scroll");
      return {
        dbg: window.__TEAMWORK_UI_DEBUG__,
        scrollHeight: sc.scrollHeight,
        clientHeight: sc.clientHeight
      };
    })()`);
    assert.equal(narrowInfo.dbg.layoutMode, "aux_pane");
    assert.ok(
      narrowInfo.scrollHeight > narrowInfo.clientHeight,
      "窄屏 4 工位时画布应支持纵向滚动",
    );
    await client.captureScreenshot(
      path.join(screenshotDir, "07-narrow-aux-pane.png"),
    );

    // 窄屏点击角色弹出底部抽屉
    const narrowAgent = narrowInfo.dbg.agentScreenRects[0];
    const narrowCanvasBox = await client.evaluate(
      `(() => { const r = document.getElementById("office-canvas").getBoundingClientRect(); return { left: r.left, top: r.top }; })()`,
    );
    await client.clickPoint(
      narrowCanvasBox.left + narrowAgent.centerX,
      narrowCanvasBox.top + narrowAgent.centerY,
    );
    await client.waitFor(
      `document.getElementById("detail-drawer").classList.contains("open")`,
    );
    await sleep(260);
    await client.captureScreenshot(
      path.join(screenshotDir, "08-narrow-drawer.png"),
    );

    // 4. 真实 iframe + PostMessageTransport 宿主握手集成检验
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await runHostIframeHandshakeTest(client);

    // 5. 最终无错与零外网请求断言
    assert.deepEqual(consoleErrors, [], `不允许出现 console.error: ${consoleErrors.join("; ")}`);
    assert.deepEqual(pageExceptions, [], `不允许出现未捕获异常: ${pageExceptions.join("; ")}`);
    assert.deepEqual(
      externalNetworkRequests,
      [],
      `不允许发出外部 HTTP/HTTPS 请求: ${externalNetworkRequests.join(", ")}`,
    );

    console.log(`[E2E] 全部 UI 验收断言通过！截图已保存至: ${screenshotDir}`);
  } finally {
    client.close();
    if (!proc.killed) {
      proc.kill();
    }
    if (!process.env.E2E_SCREENSHOT_DIR) {
      // 若未显式指定导出目录，保留在系统临时目录并打印路径方便查看，或仅在指定目录外不污染工作区
    }
  }
}

main().catch((err) => {
  console.error("[E2E] 失败:", err);
  process.exitCode = 1;
});
