import type {
  AgentSnapshot,
  LoungeSpot,
  OfficeSnapshot,
} from "../shared/types.ts";
import {
  DARK_PALETTE,
  LIGHT_PALETTE,
  drawAgentBubble,
  drawAgentSprite,
  drawCoffeeMachine,
  drawDeskStation,
  drawGardenBench,
  drawGardenTree,
  drawPottedPlant,
  drawSofaAndCat,
  drawStreetLamp,
  drawWaterCooler,
  px,
  type OfficeTheme,
  type ThemePalette,
} from "./pixel-sprites.ts";

export type LayoutMode = "global" | "aux_pane";

export interface RectBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AgentScreenRectDebug {
  id: string;
  role: string;
  state: string;
  visualPhase: "seated" | "returning" | "leaving" | "lounge";
  x: number;
  y: number;
  w: number;
  h: number;
  centerX: number;
  centerY: number;
}

export interface OfficeDebugState {
  renderedDeskCount: number;
  seatedCount: number;
  returningCount: number;
  activeAgentCount: number;
  loungeAgentCount: number;
  theme: OfficeTheme;
  layoutMode: LayoutMode;
  canvasWidth: number;
  canvasHeight: number;
  doorOpenRatio: number;
  agentScreenRects: AgentScreenRectDebug[];
}

interface DustParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
}

interface FireflyParticle {
  x: number;
  y: number;
  phase: number;
  speedX: number;
  speedY: number;
}

interface VisualAgentRuntime {
  agent: AgentSnapshot;
  visualPhase: "seated" | "returning" | "leaving" | "lounge";
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  lastWokeAtSeen: number | null;
  hitRect: RectBox;
}

interface OfficeLayout {
  mode: LayoutMode;
  width: number;
  height: number;
  officeRect: RectBox;
  loungeRect: RectBox;
  gardenRect: RectBox;
  doorRect: RectBox;
  doorOrientation: "vertical" | "horizontal";
  deskCols: number;
  deskRowHeight: number;
  deskColWidth: number;
  deskOriginX: number;
  deskOriginY: number;
  coffeePos: { x: number; y: number };
  sofaPos: { x: number; y: number };
  coolerPos: { x: number; y: number };
  plantPositions: Array<{ x: number; y: number }>;
  benchPos: { x: number; y: number };
  treePositions: Array<{ x: number; y: number }>;
  lampPositions: Array<{ x: number; y: number }>;
  pathRect: RectBox;
}

interface WindowWithDebug extends Window {
  __TEAMWORK_UI_DEBUG__?: OfficeDebugState;
}

const WALK_SPEED_PX_PER_SEC = 360;

export class OfficeRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly onSelectAgent: (agent: AgentSnapshot) => void;
  private readonly onDeskCountChange?: (renderedDeskCount: number) => void;
  private theme: OfficeTheme = "light";
  private snapshot: OfficeSnapshot | null = null;
  private runtimes = new Map<string, VisualAgentRuntime>();
  private selectedAgentId: string | null = null;
  private rafId: number | null = null;
  private lastFrameTs = 0;
  private frameTick = 0;
  private doorOpenRatio = 0;
  private lastPublishedDeskCount = -1;
  private dustParticles: DustParticle[] = [];
  private fireflies: FireflyParticle[] = [];
  private currentLayout: OfficeLayout;
  private cssWidth = 960;
  private cssHeight = 520;
  private hasInitialSnapshot = false;

  constructor(
    canvas: HTMLCanvasElement,
    onSelectAgent: (agent: AgentSnapshot) => void,
    onDeskCountChange?: (renderedDeskCount: number) => void,
  ) {
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("无法获取 Canvas 2D 渲染上下文");
    }
    this.canvas = canvas;
    this.ctx = context;
    this.onSelectAgent = onSelectAgent;
    this.onDeskCountChange = onDeskCountChange;
    this.currentLayout = this.computeLayout(960, 4);
    this.initFireflies();
  }

  private initFireflies(): void {
    this.fireflies = [];
    for (let i = 0; i < 12; i += 1) {
      this.fireflies.push({
        x: (i * 73 + 29) % 240,
        y: (i * 47 + 41) % 320,
        phase: i * 0.7,
        speedX: ((i % 3) - 1) * 10 + 6,
        speedY: ((i % 2) === 0 ? 1 : -1) * 8,
      });
    }
  }

  setTheme(theme: OfficeTheme): void {
    this.theme = theme;
  }

  setSelectedAgentId(agentId: string | null): void {
    this.selectedAgentId = agentId;
  }

  start(): void {
    if (this.rafId !== null) {
      return;
    }
    this.lastFrameTs = performance.now();
    const loop = (ts: number) => {
      const dt = Math.min(0.08, Math.max(0.008, (ts - this.lastFrameTs) / 1000));
      this.lastFrameTs = ts;
      this.frameTick += 1;
      this.stepSimulation(dt);
      this.render();
      this.rafId = window.requestAnimationFrame(loop);
    };
    this.rafId = window.requestAnimationFrame(loop);
  }

  destroy(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  resize(containerWidth: number, containerHeight: number): void {
    const safeW = Math.max(300, Math.floor(containerWidth));
    this.cssWidth = safeW;
    const deskSlotsNeeded = Math.max(
      1,
      this.snapshot ? this.snapshot.agents.filter((a) => a.seatedAtDesk).length : 2,
    );
    this.currentLayout = this.computeLayout(safeW, deskSlotsNeeded, containerHeight);
    this.cssHeight = this.currentLayout.height;
    this.applyCanvasResolution();
    this.recomputeAllTargets();
  }

  updateSnapshot(snapshot: OfficeSnapshot): void {
    const prevSnapshot = this.snapshot;
    this.snapshot = snapshot;

    const seatedCount = snapshot.agents.filter((a) => a.seatedAtDesk).length;
    this.currentLayout = this.computeLayout(
      this.cssWidth,
      Math.max(1, seatedCount),
      this.cssHeight,
    );
    this.cssHeight = this.currentLayout.height;
    this.applyCanvasResolution();

    const seenIds = new Set<string>();
    const isInitial = !this.hasInitialSnapshot || prevSnapshot === null;
    this.hasInitialSnapshot = true;

    for (const agent of snapshot.agents) {
      seenIds.add(agent.id);
      const existing = this.runtimes.get(agent.id);
      const target = this.resolveTargetCoords(agent);

      if (!existing) {
        const startPhase = agent.seatedAtDesk ? "seated" : "lounge";
        this.runtimes.set(agent.id, {
          agent,
          visualPhase: startPhase,
          x: target.x,
          y: target.y,
          targetX: target.x,
          targetY: target.y,
          lastWokeAtSeen: agent.lastWokeAt,
          hitRect: { x: target.x - 16, y: target.y - 28, w: 32, h: 40 },
        });
        continue;
      }

      const prevPhase = existing.visualPhase;
      const prevWasIdle = prevPhase === "lounge" || prevPhase === "leaving";
      const wokeUpdated =
        agent.lastWokeAt !== null && agent.lastWokeAt !== existing.lastWokeAtSeen;

      existing.agent = agent;
      existing.targetX = target.x;
      existing.targetY = target.y;

      if (agent.seatedAtDesk) {
        if (!isInitial && (prevWasIdle || wokeUpdated)) {
          existing.visualPhase = "returning";
          existing.lastWokeAtSeen = agent.lastWokeAt;
          // 若此前位置已经在目标附近（极少见），保持回到起点从休闲区出发感，不瞬移
          if (Math.hypot(target.x - existing.x, target.y - existing.y) < 12 && wokeUpdated) {
            const fallbackStart = this.getLoungeCoords(
              agent.loungeSpot ?? "coffee_machine",
              agent.loungeSlot,
            );
            existing.x = fallbackStart.x;
            existing.y = fallbackStart.y;
          }
        } else if (prevPhase !== "returning") {
          existing.visualPhase = "seated";
          existing.x = target.x;
          existing.y = target.y;
          existing.lastWokeAtSeen = agent.lastWokeAt;
        }
      } else {
        // 空闲离座瞬间：立即退出 seated 阶段，绝不留下空桌子
        if (prevPhase === "seated" || prevPhase === "returning") {
          existing.visualPhase = "leaving";
        } else if (Math.hypot(target.x - existing.x, target.y - existing.y) <= 4) {
          existing.visualPhase = "lounge";
          existing.x = target.x;
          existing.y = target.y;
        }
      }
    }

    for (const key of this.runtimes.keys()) {
      if (!seenIds.has(key)) {
        this.runtimes.delete(key);
      }
    }
  }

  private applyCanvasResolution(): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(this.cssWidth * dpr);
    const targetH = Math.round(this.cssHeight * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.canvas.style.width = `${this.cssWidth}px`;
    this.canvas.style.height = `${this.cssHeight}px`;
  }

  private computeLayout(
    width: number,
    seatedCount: number,
    viewportHeightHint = 500,
  ): OfficeLayout {
    const mode: LayoutMode = width < 640 ? "aux_pane" : "global";

    if (mode === "aux_pane") {
      const deskCols = 2;
      const rows = Math.max(1, Math.ceil(seatedCount / deskCols));
      const deskRowHeight = 144;
      const officeH = Math.max(246, 118 + rows * deskRowHeight);
      const loungeH = 190;
      const doorBandH = 26;
      const gardenH = 210;
      const totalH = officeH + loungeH + doorBandH + gardenH;

      const officeRect: RectBox = { x: 0, y: 0, w: width, h: officeH };
      const loungeRect: RectBox = { x: 0, y: officeH, w: width, h: loungeH };
      const doorRect: RectBox = {
        x: Math.round(width * 0.5 - 46),
        y: officeH + loungeH,
        w: 92,
        h: doorBandH,
      };
      const gardenRect: RectBox = {
        x: 0,
        y: officeH + loungeH + doorBandH,
        w: width,
        h: gardenH,
      };
      const deskColWidth = Math.floor((width - 24) / deskCols);

      return {
        mode,
        width,
        height: totalH,
        officeRect,
        loungeRect,
        gardenRect,
        doorRect,
        doorOrientation: "horizontal",
        deskCols,
        deskRowHeight,
        deskColWidth,
        deskOriginX: 12 + Math.floor(deskColWidth / 2),
        deskOriginY: 132,
        coffeePos: { x: 24, y: officeH + 56 },
        sofaPos: { x: Math.max(130, width - 110), y: officeH + 68 },
        coolerPos: { x: Math.max(88, Math.round(width * 0.42)), y: officeH + 48 },
        plantPositions: [
          { x: 14, y: 42 },
          { x: width - 34, y: 42 },
          { x: 16, y: officeH + 148 },
        ],
        benchPos: { x: Math.max(120, width - 92), y: gardenRect.y + 84 },
        treePositions: [
          { x: 14, y: gardenRect.y + 20 },
          { x: width - 54, y: gardenRect.y + 22 },
        ],
        lampPositions: [{ x: Math.round(width * 0.52), y: gardenRect.y + 24 }],
        pathRect: {
          x: 20,
          y: gardenRect.y + 126,
          w: width - 40,
          h: 40,
        },
      };
    }

    // 宽屏 global 模式：三区横向排布
    const officeW = Math.round(width * 0.52);
    const loungeW = Math.round(width * 0.23);
    const doorW = 24;
    const gardenW = width - officeW - loungeW - doorW;

    const deskCols = officeW >= 540 ? 3 : 2;
    const rows = Math.max(1, Math.ceil(seatedCount / deskCols));
    const deskRowHeight = 148;
    const minNeededH = Math.max(460, 128 + rows * deskRowHeight + 36);
    const height = Math.max(minNeededH, Math.min(620, Math.floor(viewportHeightHint)));

    const officeRect: RectBox = { x: 0, y: 0, w: officeW, h: height };
    const loungeRect: RectBox = { x: officeW, y: 0, w: loungeW, h: height };
    const doorRect: RectBox = {
      x: officeW + loungeW,
      y: Math.round(height * 0.42),
      w: doorW,
      h: 96,
    };
    const gardenRect: RectBox = {
      x: officeW + loungeW + doorW,
      y: 0,
      w: gardenW,
      h: height,
    };
    const deskColWidth = Math.floor((officeW - 32) / deskCols);

    return {
      mode,
      width,
      height,
      officeRect,
      loungeRect,
      gardenRect,
      doorRect,
      doorOrientation: "vertical",
      deskCols,
      deskRowHeight,
      deskColWidth,
      deskOriginX: 16 + Math.floor(deskColWidth / 2),
      deskOriginY: 132,
      coffeePos: { x: loungeRect.x + 22, y: 92 },
      sofaPos: { x: loungeRect.x + Math.max(24, loungeW - 86), y: height - 150 },
      coolerPos: { x: loungeRect.x + Math.max(80, Math.round(loungeW * 0.58)), y: 84 },
      plantPositions: [
        { x: 16, y: 42 },
        { x: officeW - 36, y: 42 },
        { x: loungeRect.x + 18, y: height - 74 },
      ],
      benchPos: {
        x: gardenRect.x + Math.max(16, Math.round(gardenW * 0.46)),
        y: height - 140,
      },
      treePositions: [
        { x: gardenRect.x + 16, y: 48 },
        { x: gardenRect.x + Math.max(54, gardenW - 56), y: 58 },
      ],
      lampPositions: [
        { x: gardenRect.x + Math.round(gardenW * 0.48), y: 120 },
      ],
      pathRect: {
        x: gardenRect.x + 18,
        y: Math.round(height * 0.48),
        w: Math.max(60, gardenW - 36),
        h: 44,
      },
    };
  }

  private getDeskCoords(deskIndex: number): { x: number; y: number } {
    const col = deskIndex % this.currentLayout.deskCols;
    const row = Math.floor(deskIndex / this.currentLayout.deskCols);
    return {
      x: this.currentLayout.deskOriginX + col * this.currentLayout.deskColWidth,
      y: this.currentLayout.deskOriginY + row * this.currentLayout.deskRowHeight,
    };
  }

  private getLoungeCoords(
    spot: LoungeSpot,
    slot: number,
  ): { x: number; y: number } {
    const L = this.currentLayout;
    const safeSlot = ((slot % 4) + 4) % 4;

    if (spot === "coffee_machine") {
      const offsets = [
        { dx: 18, dy: 54 },
        { dx: 54, dy: 44 },
        { dx: -4, dy: 72 },
        { dx: 42, dy: 76 },
      ];
      const off = offsets[safeSlot]!;
      return {
        x: Math.min(L.loungeRect.x + L.loungeRect.w - 24, Math.max(L.loungeRect.x + 22, L.coffeePos.x + off.dx)),
        y: Math.min(L.loungeRect.y + L.loungeRect.h - 24, L.coffeePos.y + off.dy),
      };
    }

    if (spot === "sofa_cat") {
      const offsets = [
        { dx: 18, dy: 18 },
        { dx: 40, dy: 24 },
        { dx: -16, dy: 28 },
        { dx: 18, dy: 52 },
      ];
      const off = offsets[safeSlot]!;
      return {
        x: Math.min(L.loungeRect.x + L.loungeRect.w - 24, Math.max(L.loungeRect.x + 22, L.sofaPos.x + off.dx)),
        y: Math.min(L.loungeRect.y + L.loungeRect.h - 22, L.sofaPos.y + off.dy),
      };
    }

    if (spot === "garden_path") {
      const stepX = (L.pathRect.w - 32) / 3;
      return {
        x: L.pathRect.x + 16 + safeSlot * stepX,
        y: L.pathRect.y + 18 + (safeSlot % 2 === 0 ? -4 : 6),
      };
    }

    // garden_bench
    const benchOffsets = [
      { dx: 14, dy: 12 },
      { dx: 34, dy: 12 },
      { dx: -16, dy: 22 },
      { dx: 54, dy: 22 },
    ];
    const bo = benchOffsets[safeSlot]!;
    return {
      x: Math.min(L.gardenRect.x + L.gardenRect.w - 20, Math.max(L.gardenRect.x + 20, L.benchPos.x + bo.dx)),
      y: Math.min(L.gardenRect.y + L.gardenRect.h - 22, L.benchPos.y + bo.dy),
    };
  }

  private resolveTargetCoords(agent: AgentSnapshot): { x: number; y: number } {
    if (agent.seatedAtDesk && agent.deskIndex !== null) {
      return this.getDeskCoords(agent.deskIndex);
    }
    return this.getLoungeCoords(
      agent.loungeSpot ?? "coffee_machine",
      agent.loungeSlot,
    );
  }

  private recomputeAllTargets(): void {
    for (const rt of this.runtimes.values()) {
      const target = this.resolveTargetCoords(rt.agent);
      rt.targetX = target.x;
      rt.targetY = target.y;
      if (rt.visualPhase === "seated" || rt.visualPhase === "lounge") {
        rt.x = target.x;
        rt.y = target.y;
      }
    }
  }

  private stepSimulation(dt: number): void {
    let anyNearDoor = false;
    const doorCenterX = this.currentLayout.doorRect.x + this.currentLayout.doorRect.w / 2;
    const doorCenterY = this.currentLayout.doorRect.y + this.currentLayout.doorRect.h / 2;

    for (const rt of this.runtimes.values()) {
      if (rt.visualPhase === "returning" || rt.visualPhase === "leaving") {
        const dx = rt.targetX - rt.x;
        const dy = rt.targetY - rt.y;
        const dist = Math.hypot(dx, dy);
        if (dist <= 4) {
          rt.x = rt.targetX;
          rt.y = rt.targetY;
          rt.visualPhase = rt.agent.seatedAtDesk ? "seated" : "lounge";
        } else {
          const step = Math.min(dist, WALK_SPEED_PX_PER_SEC * dt);
          rt.x += (dx / dist) * step;
          rt.y += (dy / dist) * step;

          if (rt.visualPhase === "returning" && this.frameTick % 4 === 0) {
            this.dustParticles.push({
              x: rt.x,
              y: rt.y + 8,
              vx: -(dx / dist) * 24 + (Math.random() - 0.5) * 14,
              vy: -12 - Math.random() * 10,
              life: 0.35,
              maxLife: 0.35,
            });
          }
        }
      }

      if (Math.hypot(rt.x - doorCenterX, rt.y - doorCenterY) < 62) {
        anyNearDoor = true;
      }
    }

    const doorTarget = anyNearDoor ? 1 : 0;
    const doorRate = dt * 4.5;
    if (this.doorOpenRatio < doorTarget) {
      this.doorOpenRatio = Math.min(1, this.doorOpenRatio + doorRate);
    } else if (this.doorOpenRatio > doorTarget) {
      this.doorOpenRatio = Math.max(0, this.doorOpenRatio - doorRate);
    }

    this.dustParticles = this.dustParticles.filter((p) => {
      p.life -= dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      return p.life > 0;
    });

    if (this.theme === "dark") {
      for (const f of this.fireflies) {
        f.phase += dt * 2.6;
        f.x += f.speedX * dt;
        f.y += f.speedY * dt;
        if (f.x < 0) f.x += Math.max(60, this.currentLayout.gardenRect.w - 16);
        if (f.x > Math.max(60, this.currentLayout.gardenRect.w - 16)) f.x = 8;
        if (f.y < 0) f.y += Math.max(60, this.currentLayout.gardenRect.h - 24);
        if (f.y > Math.max(60, this.currentLayout.gardenRect.h - 24)) f.y = 12;
      }
    }
  }

  private render(): void {
    const ctx = this.ctx;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const L = this.currentLayout;
    const palette: ThemePalette =
      this.theme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, L.width, L.height);

    // 1. 第一层：地板、墙面、窗户与室外草坪石板路
    this.drawLayer1FloorsAndWalls(ctx, L, palette);

    // 2. 第二层：固定家具 + 当前已真正就座的动态工位（严格 0 空桌）
    const seatedRuntimes: VisualAgentRuntime[] = [];
    for (const rt of this.runtimes.values()) {
      if (rt.visualPhase === "seated") {
        seatedRuntimes.push(rt);
      }
    }
    this.drawLayer2FurnitureAndDesks(ctx, L, palette, seatedRuntimes);

    // 3. 第三层：角色精灵与粒子
    const orderedRuntimes = [...this.runtimes.values()].sort((a, b) => a.y - b.y);
    for (const p of this.dustParticles) {
      const alpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = `rgba(226, 232, 240, ${alpha.toFixed(2)})`;
      ctx.fillRect(Math.round(p.x - 2), Math.round(p.y - 2), 4, 4);
    }

    for (const rt of orderedRuntimes) {
      let pose: "seated" | "walking" | "coffee" | "sofa" | "bench" = "seated";
      if (rt.visualPhase === "returning" || rt.visualPhase === "leaving") {
        pose = "walking";
      } else if (rt.visualPhase === "lounge") {
        const spot = rt.agent.loungeSpot ?? "coffee_machine";
        if (spot === "coffee_machine") pose = "coffee";
        else if (spot === "sofa_cat") pose = "sofa";
        else if (spot === "garden_bench") pose = "bench";
        else pose = "walking";
      }

      const drawX =
        pose === "walking" && rt.visualPhase === "lounge"
          ? rt.x + Math.sin(this.frameTick * 0.04 + rt.agent.loungeSlot) * 8
          : rt.x;

      const hitBox = drawAgentSprite(
        ctx,
        drawX,
        rt.y,
        rt.agent,
        pose,
        this.frameTick,
      );
      rt.hitRect = hitBox;

      if (this.selectedAgentId === rt.agent.id) {
        ctx.strokeStyle = "#facc15";
        ctx.lineWidth = 2;
        ctx.strokeRect(
          Math.round(hitBox.x - 2),
          Math.round(hitBox.y - 2),
          Math.round(hitBox.w + 4),
          Math.round(hitBox.h + 4),
        );
      }
    }

    if (this.theme === "dark") {
      for (const f of this.fireflies) {
        const glow = 0.4 + 0.6 * Math.abs(Math.sin(f.phase));
        ctx.fillStyle = `rgba(253, 224, 71, ${glow.toFixed(2)})`;
        ctx.fillRect(
          Math.round(L.gardenRect.x + 8 + f.x),
          Math.round(L.gardenRect.y + 12 + f.y),
          3,
          3,
        );
      }
    }

    // 4. 第四层：玻璃推拉门框等前景
    this.drawLayer4SlidingDoor(ctx, L, palette);

    // 5. 第五层：所有悬浮气泡最后统一绘制，绝不被角色、门框或工位遮挡
    for (const rt of orderedRuntimes) {
      const bubbleX = rt.hitRect.x + rt.hitRect.w / 2;
      const bubbleY = rt.y;
      drawAgentBubble(
        ctx,
        bubbleX,
        bubbleY,
        L.width,
        L.height,
        rt.agent,
        rt.visualPhase === "returning",
        palette,
      );
    }

    ctx.restore();
    this.publishDebugState(seatedRuntimes.length);
  }

  private drawLayer1FloorsAndWalls(
    ctx: CanvasRenderingContext2D,
    L: OfficeLayout,
    palette: ThemePalette,
  ): void {
    // 主办公区地板网格
    px(ctx, L.officeRect.x, L.officeRect.y, L.officeRect.w, L.officeRect.h, palette.floorA);
    const tileSize = 24;
    for (let y = L.officeRect.y + 44; y < L.officeRect.y + L.officeRect.h; y += tileSize) {
      for (let x = L.officeRect.x; x < L.officeRect.x + L.officeRect.w; x += tileSize) {
        if (((Math.floor(x / tileSize) + Math.floor(y / tileSize)) % 2) === 0) {
          px(ctx, x, y, tileSize, tileSize, palette.floorB);
        }
        px(ctx, x, y + tileSize - 1, tileSize, 1, palette.floorLine);
      }
    }

    // 主办公区顶部墙面与双态窗户（从 x + 150 开始避开区标文字）
    px(ctx, L.officeRect.x, L.officeRect.y, L.officeRect.w, 44, palette.wallBg);
    px(ctx, L.officeRect.x, L.officeRect.y + 40, L.officeRect.w, 4, palette.wallTrim);
    const winStep = 112;
    for (let wx = L.officeRect.x + 152; wx < L.officeRect.x + L.officeRect.w - 60; wx += winStep) {
      px(ctx, wx, L.officeRect.y + 6, 48, 28, palette.wallTrim);
      px(ctx, wx + 3, L.officeRect.y + 9, 42, 22, palette.windowSky);
      px(ctx, wx + 23, L.officeRect.y + 9, 2, 22, palette.wallTrim);
      if (palette.theme === "dark") {
        px(ctx, wx + 8, L.officeRect.y + 13, 4, 4, palette.windowGlow);
        px(ctx, wx + 32, L.officeRect.y + 15, 2, 2, "#ffffff");
        px(ctx, wx + 15, L.officeRect.y + 22, 2, 2, "#ffffff");
      } else {
        px(ctx, wx + 8, L.officeRect.y + 12, 8, 4, palette.windowGlow);
        px(ctx, wx + 29, L.officeRect.y + 18, 12, 4, "#ffffff");
      }
    }

    // 室内茶水间地板与墙面
    px(ctx, L.loungeRect.x, L.loungeRect.y, L.loungeRect.w, L.loungeRect.h, palette.loungeFloorA);
    for (let y = L.loungeRect.y + 44; y < L.loungeRect.y + L.loungeRect.h; y += 20) {
      for (let x = L.loungeRect.x; x < L.loungeRect.x + L.loungeRect.w; x += 20) {
        if (((Math.floor(x / 20) + Math.floor(y / 20)) % 2) === 0) {
          px(ctx, x, y, 20, 20, palette.loungeFloorB);
        }
      }
    }
    px(ctx, L.loungeRect.x, L.loungeRect.y, L.loungeRect.w, 44, palette.wallAccent);
    px(ctx, L.loungeRect.x, L.loungeRect.y + 40, L.loungeRect.w, 4, palette.wallTrim);

    // 办公区与茶水间软隔断墙柱，以及门廊过渡地板（覆盖整条推拉门带，杜绝任何残影）
    if (L.mode === "global") {
      px(ctx, L.loungeRect.x - 2, 0, 4, L.height, palette.wallTrim);
      px(ctx, L.doorRect.x, 0, L.doorRect.w, L.height, palette.loungeFloorB);
      px(ctx, L.doorRect.x, L.doorRect.y, L.doorRect.w, L.doorRect.h, palette.gardenPathA);
    } else {
      px(ctx, 0, L.loungeRect.y - 2, L.width, 4, palette.wallTrim);
      px(ctx, 0, L.doorRect.y, L.width, L.doorRect.h, palette.loungeFloorB);
      px(ctx, L.doorRect.x, L.doorRect.y, L.doorRect.w, L.doorRect.h, palette.gardenPathA);
    }

    // 室外花园草坪与林荫石板路
    px(ctx, L.gardenRect.x, L.gardenRect.y, L.gardenRect.w, L.gardenRect.h, palette.gardenGrassA);
    for (let y = L.gardenRect.y; y < L.gardenRect.y + L.gardenRect.h; y += 28) {
      for (let x = L.gardenRect.x; x < L.gardenRect.x + L.gardenRect.w; x += 28) {
        if (((Math.floor(x / 28) + Math.floor(y / 28)) % 2) === 0) {
          px(ctx, x, y, 28, 28, palette.gardenGrassB);
        }
      }
    }
    // 石板林荫道
    px(ctx, L.pathRect.x, L.pathRect.y, L.pathRect.w, L.pathRect.h, palette.gardenPathBorder);
    for (let sx = L.pathRect.x + 4; sx < L.pathRect.x + L.pathRect.w - 18; sx += 26) {
      px(
        ctx,
        sx,
        L.pathRect.y + 4,
        20,
        L.pathRect.h - 8,
        ((sx >> 3) % 2 === 0) ? palette.gardenPathA : palette.gardenPathB,
      );
    }

    // 分区标签水印（高对比度中文区标）
    ctx.save();
    ctx.font = 'bold 11px "Microsoft YaHei", "PingFang SC", system-ui, sans-serif';
    ctx.fillStyle = palette.theme === "dark" ? "rgba(241,245,249,0.72)" : "rgba(30,41,59,0.68)";
    ctx.fillText("主办公区（动态工位）", L.officeRect.x + 12, L.officeRect.y + 18);
    ctx.fillText("茶水间摸鱼角", L.loungeRect.x + 12, L.loungeRect.y + 18);
    ctx.fillText("室外花园林荫道", L.gardenRect.x + 12, L.gardenRect.y + 18);
    ctx.restore();
  }

  private drawLayer2FurnitureAndDesks(
    ctx: CanvasRenderingContext2D,
    L: OfficeLayout,
    palette: ThemePalette,
    seatedRuntimes: VisualAgentRuntime[],
  ): void {
    // 固定绿植
    for (const pt of L.plantPositions) {
      drawPottedPlant(ctx, pt.x, pt.y, palette);
    }

    // 茶水间家具：咖啡机、饮水机、懒人沙发与橘猫
    drawCoffeeMachine(ctx, L.coffeePos.x, L.coffeePos.y, palette, this.frameTick);
    drawWaterCooler(ctx, L.coolerPos.x, L.coolerPos.y, palette);
    drawSofaAndCat(ctx, L.sofaPos.x, L.sofaPos.y, palette, this.frameTick);

    // 室外花园家具：树木、长椅、路灯
    for (const tr of L.treePositions) {
      drawGardenTree(ctx, tr.x, tr.y, palette);
    }
    drawGardenBench(ctx, L.benchPos.x, L.benchPos.y, palette);
    for (const lp of L.lampPositions) {
      drawStreetLamp(ctx, lp.x, lp.y, palette);
    }

    // 核心铁律：仅绘制当前已在工位坐下的智能体对应工位，绝不画多余空桌！
    for (const rt of seatedRuntimes) {
      drawDeskStation(
        ctx,
        rt.x,
        rt.y,
        palette,
        rt.agent.state,
        this.frameTick,
      );
    }
  }

  private drawLayer4SlidingDoor(
    ctx: CanvasRenderingContext2D,
    L: OfficeLayout,
    palette: ThemePalette,
  ): void {
    const D = L.doorRect;
    if (L.doorOrientation === "vertical") {
      // 上下外墙框
      px(ctx, D.x + 6, 0, 12, D.y, palette.doorFrame);
      px(ctx, D.x + 6, D.y + D.h, 12, L.height - (D.y + D.h), palette.doorFrame);
      // 门框导轨
      px(ctx, D.x + 4, D.y - 4, 16, 4, palette.metalDark);
      px(ctx, D.x + 4, D.y + D.h, 16, 4, palette.metalDark);

      // 自动向两侧滑开的半透明玻璃门扇
      const halfH = Math.floor(D.h / 2);
      const slide = Math.round(this.doorOpenRatio * (halfH - 4));
      const topLeafH = Math.max(4, halfH - slide);
      const botLeafH = Math.max(4, halfH - slide);

      px(ctx, D.x + 7, D.y, 10, topLeafH, palette.glassTint);
      px(ctx, D.x + 8, D.y + 2, 3, Math.max(2, topLeafH - 4), palette.glassHighlight);
      px(ctx, D.x + 7, D.y + D.h - botLeafH, 10, botLeafH, palette.glassTint);
      px(ctx, D.x + 8, D.y + D.h - botLeafH + 2, 3, Math.max(2, botLeafH - 4), palette.glassHighlight);
    } else {
      // 窄屏横向玻璃推拉门
      px(ctx, 0, D.y + 7, D.x, 12, palette.doorFrame);
      px(ctx, D.x + D.w, D.y + 7, L.width - (D.x + D.w), 12, palette.doorFrame);
      px(ctx, D.x - 4, D.y + 5, 4, 16, palette.metalDark);
      px(ctx, D.x + D.w, D.y + 5, 4, 16, palette.metalDark);

      const halfW = Math.floor(D.w / 2);
      const slide = Math.round(this.doorOpenRatio * (halfW - 4));
      const leftLeafW = Math.max(4, halfW - slide);
      const rightLeafW = Math.max(4, halfW - slide);

      px(ctx, D.x, D.y + 8, leftLeafW, 10, palette.glassTint);
      px(ctx, D.x + 2, D.y + 9, Math.max(2, leftLeafW - 4), 3, palette.glassHighlight);
      px(ctx, D.x + D.w - rightLeafW, D.y + 8, rightLeafW, 10, palette.glassTint);
      px(ctx, D.x + D.w - rightLeafW + 2, D.y + 9, Math.max(2, rightLeafW - 4), 3, palette.glassHighlight);
    }
  }

  /**
   * 严格锚定角色躯干矩形进行命中检测（含 6px 点击容差），绝不误触悬浮气泡。
   */
  hitTestAgent(cssX: number, cssY: number): AgentSnapshot | null {
    const pad = 6;
    const ordered = [...this.runtimes.values()].sort((a, b) => b.y - a.y);
    for (const rt of ordered) {
      const r = rt.hitRect;
      if (
        cssX >= r.x - pad &&
        cssX <= r.x + r.w + pad &&
        cssY >= r.y - pad &&
        cssY <= r.y + r.h + pad
      ) {
        return rt.agent;
      }
    }
    return null;
  }

  handleCanvasClick(cssX: number, cssY: number): AgentSnapshot | null {
    const hit = this.hitTestAgent(cssX, cssY);
    if (hit) {
      this.selectedAgentId = hit.id;
      this.onSelectAgent(hit);
    }
    return hit;
  }

  getDebugState(): OfficeDebugState {
    let seatedCount = 0;
    let returningCount = 0;
    let activeAgentCount = 0;
    let loungeAgentCount = 0;
    const agentScreenRects: AgentScreenRectDebug[] = [];

    for (const rt of this.runtimes.values()) {
      if (rt.visualPhase === "seated") seatedCount += 1;
      if (rt.visualPhase === "returning") returningCount += 1;
      if (rt.agent.logicalActive) activeAgentCount += 1;
      else loungeAgentCount += 1;

      agentScreenRects.push({
        id: rt.agent.id,
        role: rt.agent.role,
        state: rt.agent.state,
        visualPhase: rt.visualPhase,
        x: Math.round(rt.hitRect.x),
        y: Math.round(rt.hitRect.y),
        w: Math.round(rt.hitRect.w),
        h: Math.round(rt.hitRect.h),
        centerX: Math.round(rt.hitRect.x + rt.hitRect.w / 2),
        centerY: Math.round(rt.hitRect.y + rt.hitRect.h / 2),
      });
    }

    return {
      renderedDeskCount: seatedCount,
      seatedCount,
      returningCount,
      activeAgentCount,
      loungeAgentCount,
      theme: this.theme,
      layoutMode: this.currentLayout.mode,
      canvasWidth: this.cssWidth,
      canvasHeight: this.cssHeight,
      doorOpenRatio: Number(this.doorOpenRatio.toFixed(2)),
      agentScreenRects,
    };
  }

  private publishDebugState(renderedDeskCount: number): void {
    const state = this.getDebugState();
    state.renderedDeskCount = renderedDeskCount;
    this.canvas.dataset["renderedDesks"] = String(renderedDeskCount);
    this.canvas.dataset["seatedCount"] = String(state.seatedCount);
    this.canvas.dataset["theme"] = state.theme;
    this.canvas.dataset["layoutMode"] = state.layoutMode;
    (window as WindowWithDebug).__TEAMWORK_UI_DEBUG__ = state;
    if (this.lastPublishedDeskCount !== renderedDeskCount) {
      this.lastPublishedDeskCount = renderedDeskCount;
      this.onDeskCountChange?.(renderedDeskCount);
    }
  }
}
