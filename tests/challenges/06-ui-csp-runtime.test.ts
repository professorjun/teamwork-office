import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_DEMO_SCENARIO, getDemoSnapshotAtStep } from "../../src/shared/demo-scenarios.ts";
import type { AgentSnapshot, OfficeSnapshot } from "../../src/shared/types.ts";
import { OfficeRenderer } from "../../src/ui/office-renderer.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const DIST_UI_HTML = path.join(ROOT_DIR, "dist", "ui", "index.html");

const KNOWN_SDK_URL_ALLOWLIST = [
  "http://[${",
  "https://json-schema.org/",
  "http://json-schema.org/",
  "https://github.com/modelcontextprotocol/",
  "https://*.example.com",
];

function createMockCanvasAndWindow(): {
  canvas: HTMLCanvasElement;
  cleanup: () => void;
} {
  const noop = () => undefined;
  const mockCtx = {
    imageSmoothingEnabled: true,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    save: noop,
    restore: noop,
    setTransform: noop,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    fillText: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    closePath: noop,
    fill: noop,
    stroke: noop,
    arc: noop,
    roundRect: noop,
    measureText: (txt: string) => ({ width: txt.length * 7 }),
  };

  const mockCanvas = {
    width: 960,
    height: 520,
    style: { width: "960px", height: "520px" },
    dataset: {} as Record<string, string>,
    getContext: (type: string) => (type === "2d" ? mockCtx : null),
  } as unknown as HTMLCanvasElement;

  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    devicePixelRatio: 1,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: noop,
  };

  return {
    canvas: mockCanvas,
    cleanup: () => {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
    },
  };
}

describe("Challenge 06: UI CSP 与 Canvas 运行时边界探针", () => {
  it("dist/ui/index.html 无隐藏动态 fetch/eval/new Function/XMLHttpRequest/WebSocket/import() 与未授权 HTTP(S) 字符串", () => {
    assert.equal(fs.existsSync(DIST_UI_HTML), true, "dist/ui/index.html 必须存在");
    const html = fs.readFileSync(DIST_UI_HTML, "utf8");

    const dynamicCodeAndNetworkPatterns: Array<{ name: string; re: RegExp }> = [
      { name: "fetch(", re: /\bfetch\s*\(/g },
      { name: "eval(", re: /\beval\s*\(/g },
      { name: "new Function(", re: /\bnew\s+Function\s*\(/g },
      { name: "Function(", re: /\bFunction\s*\(/g },
      { name: "new XMLHttpRequest", re: /\bnew\s+XMLHttpRequest\b/g },
      { name: "new WebSocket", re: /\bnew\s+WebSocket\b/g },
      { name: "navigator.sendBeacon", re: /sendBeacon/g },
      { name: "动态 import(", re: /\bimport\s*\(/g },
      { name: "document.write", re: /document\.write/g },
      { name: "wss:// 或 ws://", re: /wss?:\/\//gi },
      { name: "外部 <script src=", re: /<script\b[^>]*\bsrc\s*=/i },
      { name: "外部 <link href=", re: /<link\b[^>]*\bhref\s*=/i },
      { name: "外部 <iframe src=", re: /<iframe\b[^>]*\bsrc\s*=/i },
      { name: "外部 <img src=", re: /<img\b[^>]*\bsrc\s*=\s*["']?https?:/i },
    ];

    for (const check of dynamicCodeAndNetworkPatterns) {
      const match = html.match(check.re);
      assert.equal(
        match,
        null,
        `dist/ui/index.html 发现禁止的 ${check.name}: ${match?.[0] ?? ""}`,
      );
    }

    const httpUrls = [...html.matchAll(/https?:\/\/[^\s"'`<>)]{0,100}/gi)];
    for (const m of httpUrls) {
      const urlText = m[0];
      const allowed = KNOWN_SDK_URL_ALLOWLIST.some((prefix) =>
        urlText.startsWith(prefix),
      );
      assert.equal(
        allowed,
        true,
        `发现未知 HTTP(S) 字符串，存在 CSP 违规风险: ${urlText}`,
      );
    }
  });

  it("OfficeRenderer 运行时边界：0 智能体、25 智能体、窄屏(320px)/宽屏(1280px)切换及全员摸鱼均维持工位零空桌与数值无 NaN", () => {
    const { canvas, cleanup } = createMockCanvasAndWindow();
    try {
      const renderer = new OfficeRenderer(canvas, () => undefined);

      // 1. 0 智能体空快照
      const emptySnap: OfficeSnapshot = {
        schemaVersion: 1,
        generatedAt: Date.now(),
        mode: "live",
        redacted: false,
        activeSession: null,
        sessions: [],
        agents: [],
        deskCount: 0,
      };
      renderer.resize(320, 600);
      renderer.updateSnapshot(emptySnap);
      (renderer as unknown as { render(): void }).render();
      let dbg = renderer.getDebugState();
      assert.equal(dbg.renderedDeskCount, 0);
      assert.equal(dbg.seatedCount, 0);
      assert.equal(dbg.layoutMode, "aux_pane");
      assert.ok(Number.isFinite(dbg.canvasWidth) && dbg.canvasWidth >= 300);
      assert.ok(Number.isFinite(dbg.canvasHeight) && dbg.canvasHeight > 0);

      // 2. 遍历 6 幕演示剧本（含第 5 幕全员摸鱼 0 工位、第 6 幕唤醒小跑）
      for (let step = 0; step < DEFAULT_DEMO_SCENARIO.steps.length; step += 1) {
        const snap = getDemoSnapshotAtStep(step, { nowMs: Date.now() });
        renderer.resize(step % 2 === 0 ? 380 : 1280, 760);
        renderer.updateSnapshot(snap);
        (renderer as unknown as { render(): void }).render();
        dbg = renderer.getDebugState();
        assert.equal(
          dbg.renderedDeskCount,
          dbg.seatedCount,
          `第 ${step + 1} 幕 renderedDeskCount 必须严格等于 seatedCount`,
        );
      }

      // 3. 25 个活跃智能体高密度窄屏纵向扩展
      const crowdAgents: AgentSnapshot[] = Array.from({ length: 25 }, (_, i) => ({
        id: `crowd-${i}`,
        parentId: i === 0 ? null : "crowd-0",
        rootId: "crowd-0",
        role: `成员-${i}`,
        typeName: "worker",
        isRoot: i === 0,
        state: i % 3 === 0 ? "TOOL_CALLING" : "WORKING",
        logicalActive: true,
        seatedAtDesk: true,
        deskIndex: i,
        loungeSpot: null,
        loungeSlot: 0,
        lastWokeAt: null,
        model: "claude-sonnet",
        tokens: { input: 100, output: 50, cacheRead: 0 },
        lastActiveAt: Date.now(),
        bubble: {
          mode: "work",
          inText: "输入任务",
          toolText: "run_command",
          outText: "处理中",
          loungeText: "",
        },
        logs: [],
        toolTraces: [],
      }));

      renderer.resize(320, 640);
      renderer.updateSnapshot({
        schemaVersion: 1,
        generatedAt: Date.now(),
        mode: "live",
        redacted: false,
        activeSession: null,
        sessions: [],
        agents: crowdAgents,
        deskCount: 25,
      });
      (renderer as unknown as { render(): void }).render();
      dbg = renderer.getDebugState();
      assert.equal(dbg.renderedDeskCount, 25);
      assert.equal(dbg.seatedCount, 25);
      assert.ok(dbg.canvasHeight > 1200, "窄屏 25 智能体应自动纵向延伸画布高度");
    } finally {
      cleanup();
    }
  });
});
