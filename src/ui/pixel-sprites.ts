import type { AgentSnapshot, AgentState } from "../shared/types.ts";

export type OfficeTheme = "light" | "dark";

export interface ThemePalette {
  theme: OfficeTheme;
  wallBg: string;
  wallTrim: string;
  wallAccent: string;
  floorA: string;
  floorB: string;
  floorLine: string;
  loungeFloorA: string;
  loungeFloorB: string;
  windowSky: string;
  windowGlow: string;
  gardenGrassA: string;
  gardenGrassB: string;
  gardenPathA: string;
  gardenPathB: string;
  gardenPathBorder: string;
  deskTop: string;
  deskFront: string;
  deskEdge: string;
  monitorFrame: string;
  monitorScreenA: string;
  monitorScreenB: string;
  chairSeat: string;
  chairBack: string;
  sofaMain: string;
  sofaShadow: string;
  sofaPillow: string;
  woodDark: string;
  woodLight: string;
  metalLight: string;
  metalDark: string;
  leafLight: string;
  leafDark: string;
  potTerracotta: string;
  glassTint: string;
  glassHighlight: string;
  doorFrame: string;
  lampGlow: string;
  bubbleWorkBg: string;
  bubbleWorkBorder: string;
  bubbleLoungeBg: string;
  bubbleLoungeBorder: string;
  bubbleAlertBg: string;
  bubbleAlertBorder: string;
  bubbleText: string;
  bubbleSubText: string;
  shadowRgba: string;
}

export const LIGHT_PALETTE: ThemePalette = {
  theme: "light",
  wallBg: "#f6efe2",
  wallTrim: "#d8c3a5",
  wallAccent: "#e9dcc7",
  floorA: "#e6cfa8",
  floorB: "#dec498",
  floorLine: "#cfb182",
  loungeFloorA: "#e7e1d5",
  loungeFloorB: "#dcd4c4",
  windowSky: "#8fd3f4",
  windowGlow: "#fff5cc",
  gardenGrassA: "#7ec850",
  gardenGrassB: "#6db740",
  gardenPathA: "#d8d0c0",
  gardenPathB: "#c8bfae",
  gardenPathBorder: "#a89f8d",
  deskTop: "#c68b59",
  deskFront: "#9c6644",
  deskEdge: "#6f452c",
  monitorFrame: "#2b303a",
  monitorScreenA: "#3b82f6",
  monitorScreenB: "#22c55e",
  chairSeat: "#334155",
  chairBack: "#1e293b",
  sofaMain: "#e07a5f",
  sofaShadow: "#b85c43",
  sofaPillow: "#f2cc8f",
  woodDark: "#6f4e37",
  woodLight: "#a67c52",
  metalLight: "#d1d5db",
  metalDark: "#6b7280",
  leafLight: "#4ade80",
  leafDark: "#16a34a",
  potTerracotta: "#c26d4a",
  glassTint: "rgba(147, 197, 253, 0.34)",
  glassHighlight: "rgba(255, 255, 255, 0.55)",
  doorFrame: "#475569",
  lampGlow: "rgba(253, 224, 71, 0.08)",
  bubbleWorkBg: "#fffdf7",
  bubbleWorkBorder: "#334155",
  bubbleLoungeBg: "#fffbeb",
  bubbleLoungeBorder: "#d97706",
  bubbleAlertBg: "#fff1f2",
  bubbleAlertBorder: "#e11d48",
  bubbleText: "#1e293b",
  bubbleSubText: "#475569",
  shadowRgba: "rgba(30, 41, 59, 0.18)",
};

export const DARK_PALETTE: ThemePalette = {
  theme: "dark",
  wallBg: "#1e1b2e",
  wallTrim: "#352f4d",
  wallAccent: "#28233d",
  floorA: "#2b2538",
  floorB: "#252031",
  floorLine: "#1a1624",
  loungeFloorA: "#242838",
  loungeFloorB: "#1e2230",
  windowSky: "#0f172a",
  windowGlow: "#fde68a",
  gardenGrassA: "#1c3b2f",
  gardenGrassB: "#153026",
  gardenPathA: "#3b4252",
  gardenPathB: "#2e3440",
  gardenPathBorder: "#4c566a",
  deskTop: "#5c4338",
  deskFront: "#422f27",
  deskEdge: "#271b16",
  monitorFrame: "#0f172a",
  monitorScreenA: "#38bdf8",
  monitorScreenB: "#34d399",
  chairSeat: "#475569",
  chairBack: "#1e293b",
  sofaMain: "#b85542",
  sofaShadow: "#8c3d2e",
  sofaPillow: "#d4a359",
  woodDark: "#3e2c22",
  woodLight: "#694c3a",
  metalLight: "#94a3b8",
  metalDark: "#475569",
  leafLight: "#22c55e",
  leafDark: "#15803d",
  potTerracotta: "#9a4d34",
  glassTint: "rgba(56, 189, 248, 0.22)",
  glassHighlight: "rgba(186, 230, 253, 0.32)",
  doorFrame: "#64748b",
  lampGlow: "rgba(253, 224, 71, 0.28)",
  bubbleWorkBg: "#181d2f",
  bubbleWorkBorder: "#64748b",
  bubbleLoungeBg: "#252136",
  bubbleLoungeBorder: "#f59e0b",
  bubbleAlertBg: "#3b1724",
  bubbleAlertBorder: "#fb7185",
  bubbleText: "#f1f5f9",
  bubbleSubText: "#cbd5e1",
  shadowRgba: "rgba(0, 0, 0, 0.36)",
};

export function px(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  color: string,
): void {
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
}

export interface CharacterPalette {
  hair: string;
  skin: string;
  shirt: string;
  shirtShade: string;
  pants: string;
  crown: boolean;
  glasses: boolean;
}

const CHARACTER_PRESETS: readonly CharacterPalette[] = [
  {
    hair: "#3b2314",
    skin: "#fbd3b0",
    shirt: "#2563eb",
    shirtShade: "#1d4ed8",
    pants: "#1e293b",
    crown: false,
    glasses: true,
  },
  {
    hair: "#7c2d12",
    skin: "#fde0c2",
    shirt: "#7c3aed",
    shirtShade: "#6d28d9",
    pants: "#334155",
    crown: false,
    glasses: false,
  },
  {
    hair: "#0f172a",
    skin: "#f8cba6",
    shirt: "#059669",
    shirtShade: "#047857",
    pants: "#1f2937",
    crown: false,
    glasses: false,
  },
  {
    hair: "#b45309",
    skin: "#ffe4c4",
    shirt: "#db2777",
    shirtShade: "#be185d",
    pants: "#312e81",
    crown: false,
    glasses: true,
  },
];

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function getCharacterPalette(agent: AgentSnapshot): CharacterPalette {
  if (agent.isRoot) {
    return {
      hair: "#1e293b",
      skin: "#fbd3b0",
      shirt: "#d97706",
      shirtShade: "#b45309",
      pants: "#1e293b",
      crown: true,
      glasses: false,
    };
  }
  if (agent.typeName.includes("architect") || agent.role.includes("架构")) {
    return CHARACTER_PRESETS[0]!;
  }
  if (agent.typeName.includes("pixel") || agent.role.includes("像素")) {
    return CHARACTER_PRESETS[1]!;
  }
  if (agent.typeName.includes("test") || agent.role.includes("测试")) {
    return CHARACTER_PRESETS[2]!;
  }
  const idx = hashString(agent.id) % CHARACTER_PRESETS.length;
  return CHARACTER_PRESETS[idx]!;
}

/**
 * 绘制单个动态展开的像素风工位（桌子 + 双屏显示器 + 键盘 + 工学椅 + 小台灯/绿植）
 * 仅在角色真正抵达工位坐下后由渲染器调用，确保绝不出现空工位。
 */
export function drawDeskStation(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  palette: ThemePalette,
  agentState: AgentState,
  frameTick: number,
): void {
  const deskW = 68;
  const deskH = 26;
  const x = Math.round(cx - deskW / 2);
  const y = Math.round(cy - 18);

  // 地面投影
  px(ctx, x + 2, y + 30, deskW - 4, 8, palette.shadowRgba);

  // 桌面与桌沿
  px(ctx, x, y, deskW, deskH, palette.deskEdge);
  px(ctx, x + 2, y + 2, deskW - 4, deskH - 6, palette.deskTop);
  px(ctx, x + 2, y + deskH - 4, deskW - 4, 4, palette.deskFront);

  // 桌腿
  px(ctx, x + 4, y + deskH, 5, 10, palette.deskEdge);
  px(ctx, x + deskW - 9, y + deskH, 5, 10, palette.deskEdge);

  // 双屏显示器
  const screenPulse = (frameTick >> 3) % 2 === 0;
  const scrColorA =
    agentState === "TOOL_CALLING"
      ? screenPulse
        ? "#38bdf8"
        : "#22c55e"
      : palette.monitorScreenA;
  const scrColorB =
    agentState === "THINKING"
      ? "#a855f7"
      : palette.monitorScreenB;

  // 左屏
  px(ctx, x + 10, y - 10, 22, 16, palette.monitorFrame);
  px(ctx, x + 12, y - 8, 18, 11, "#0b1120");
  px(ctx, x + 13, y - 6, 10, 2, scrColorA);
  px(ctx, x + 13, y - 3, 14, 2, "#94a3b8");
  px(ctx, x + 13, y, 8, 2, scrColorB);
  px(ctx, x + 19, y + 6, 4, 3, palette.metalDark);

  // 右屏
  px(ctx, x + 34, y - 9, 20, 15, palette.monitorFrame);
  px(ctx, x + 36, y - 7, 16, 10, "#0b1120");
  px(ctx, x + 37, y - 5, 12, 2, scrColorB);
  px(ctx, x + 37, y - 2, 7, 2, "#f59e0b");
  px(ctx, x + 42, y + 6, 4, 3, palette.metalDark);

  // 键盘与鼠标
  px(ctx, x + 18, y + 12, 20, 5, "#1e293b");
  px(ctx, x + 20, y + 13, 16, 3, "#475569");
  px(ctx, x + 42, y + 13, 5, 4, "#e2e8f0");

  // 桌面小多肉盆栽
  px(ctx, x + 4, y + 6, 7, 6, palette.potTerracotta);
  px(ctx, x + 5, y + 2, 5, 4, palette.leafLight);

  // 深夜模式桌面小台灯与暖光晕
  if (palette.theme === "dark") {
    px(ctx, x + 56, y + 3, 7, 3, "#facc15");
    px(ctx, x + 58, y + 6, 3, 6, palette.metalLight);
    px(ctx, x + 55, y + 12, 8, 3, palette.metalDark);
    ctx.fillStyle = palette.lampGlow;
    ctx.beginPath();
    ctx.arc(cx, y + 8, 38, 0, Math.PI * 2);
    ctx.fill();
  }

  // 工学椅（位于桌面下侧，被角色遮挡一半）
  px(ctx, cx - 10, cy + 16, 20, 8, palette.chairSeat);
  px(ctx, cx - 9, cy + 22, 18, 6, palette.chairBack);
  px(ctx, cx - 2, cy + 28, 4, 4, palette.metalDark);
}

/**
 * 绘制智能体像素风小人（尺寸约 24x32）
 */
export function drawAgentSprite(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  agent: AgentSnapshot,
  pose: "seated" | "walking" | "coffee" | "sofa" | "bench",
  frameTick: number,
): { x: number; y: number; w: number; h: number } {
  const cp = getCharacterPalette(agent);
  const bob =
    pose === "walking"
      ? ((frameTick >> 2) % 2 === 0 ? -1 : 1)
      : pose === "seated" && agent.state === "TOOL_CALLING"
        ? ((frameTick >> 3) % 2 === 0 ? 0 : -1)
        : 0;

  const baseX = Math.round(cx - 12);
  const baseY = Math.round(cy - 22 + bob);

  // 脚底阴影
  px(ctx, cx - 9, cy + 8, 18, 5, "rgba(15, 23, 42, 0.24)");

  // 腿/裤子
  if (pose === "walking") {
    const stride = (frameTick >> 2) % 2 === 0 ? 2 : -2;
    px(ctx, baseX + 6 + stride, baseY + 23, 5, 7, cp.pants);
    px(ctx, baseX + 13 - stride, baseY + 23, 5, 7, cp.pants);
  } else {
    px(ctx, baseX + 6, baseY + 23, 5, 6, cp.pants);
    px(ctx, baseX + 13, baseY + 23, 5, 6, cp.pants);
  }

  // 躯干上衣
  px(ctx, baseX + 5, baseY + 13, 14, 11, cp.shirt);
  px(ctx, baseX + 5, baseY + 20, 14, 4, cp.shirtShade);

  // 手臂动画
  if (pose === "seated") {
    const handShift = (frameTick >> 2) % 2 === 0 ? -2 : 0;
    px(ctx, baseX + 2, baseY + 13 + handShift, 4, 6, cp.shirtShade);
    px(ctx, baseX + 18, baseY + 13 - handShift, 4, 6, cp.shirtShade);
  } else if (pose === "coffee") {
    px(ctx, baseX + 2, baseY + 14, 4, 7, cp.shirtShade);
    px(ctx, baseX + 17, baseY + 12, 5, 6, cp.shirtShade);
    // 手持白色马克杯 + 热气
    px(ctx, baseX + 20, baseY + 11, 5, 5, "#ffffff");
    px(ctx, baseX + 21, baseY + 12, 3, 2, "#6f4e37");
    const steamY = (frameTick >> 3) % 3;
    px(ctx, baseX + 21, baseY + 7 - steamY, 2, 2, "rgba(255,255,255,0.75)");
  } else {
    const swing = pose === "walking" ? ((frameTick >> 2) % 2 === 0 ? 1 : -1) : 0;
    px(ctx, baseX + 2, baseY + 14 + swing, 4, 7, cp.shirtShade);
    px(ctx, baseX + 18, baseY + 14 - swing, 4, 7, cp.shirtShade);
  }

  // 头部与头发
  px(ctx, baseX + 5, baseY + 2, 14, 12, cp.skin);
  px(ctx, baseX + 4, baseY, 16, 5, cp.hair);
  px(ctx, baseX + 4, baseY + 4, 3, 5, cp.hair);
  px(ctx, baseX + 17, baseY + 4, 3, 5, cp.hair);

  // 眼睛与红晕
  px(ctx, baseX + 8, baseY + 7, 2, 3, "#0f172a");
  px(ctx, baseX + 14, baseY + 7, 2, 3, "#0f172a");
  px(ctx, baseX + 6, baseY + 10, 2, 1, "#fda4af");
  px(ctx, baseX + 16, baseY + 10, 2, 1, "#fda4af");

  // 眼镜点缀
  if (cp.glasses) {
    px(ctx, baseX + 7, baseY + 6, 4, 1, "#38bdf8");
    px(ctx, baseX + 13, baseY + 6, 4, 1, "#38bdf8");
    px(ctx, baseX + 11, baseY + 7, 2, 1, "#38bdf8");
  }

  // 主控金色皇冠徽章
  if (cp.crown) {
    px(ctx, baseX + 7, baseY - 4, 10, 4, "#facc15");
    px(ctx, baseX + 7, baseY - 6, 2, 2, "#fde047");
    px(ctx, baseX + 11, baseY - 7, 2, 3, "#fde047");
    px(ctx, baseX + 15, baseY - 6, 2, 2, "#fde047");
  }

  // THINKING 思考脉冲小点
  if (pose === "seated" && agent.state === "THINKING") {
    const dot = Math.floor(frameTick / 10) % 3;
    px(ctx, baseX + 8 + dot * 3, baseY - 6, 2, 2, "#a855f7");
  }

  return {
    x: baseX - 4,
    y: baseY - 6,
    w: 32,
    h: 40,
  };
}

export function drawCoffeeMachine(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  palette: ThemePalette,
  frameTick: number,
): void {
  // 吧台柜
  px(ctx, x, y + 18, 46, 22, palette.woodDark);
  px(ctx, x + 2, y + 20, 42, 6, palette.woodLight);
  // 咖啡机主体
  px(ctx, x + 8, y, 28, 20, palette.metalDark);
  px(ctx, x + 10, y + 2, 24, 14, palette.metalLight);
  px(ctx, x + 14, y + 5, 5, 5, "#ef4444");
  px(ctx, x + 22, y + 5, 5, 5, "#38bdf8");
  px(ctx, x + 16, y + 12, 10, 6, "#1f2937");
  // 热气粒子
  const shift = (frameTick >> 3) % 6;
  px(ctx, x + 15, y - 4 - shift, 3, 3, "rgba(255,255,255,0.7)");
  px(ctx, x + 25, y - 6 - ((shift + 3) % 6), 3, 3, "rgba(255,255,255,0.55)");
}

export function drawSofaAndCat(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  palette: ThemePalette,
  frameTick: number,
): void {
  // 阴影
  px(ctx, x + 2, y + 24, 54, 6, palette.shadowRgba);
  // 沙发靠背与扶手
  px(ctx, x, y, 56, 18, palette.sofaShadow);
  px(ctx, x + 4, y + 4, 48, 12, palette.sofaMain);
  // 坐垫
  px(ctx, x + 4, y + 14, 48, 10, palette.sofaMain);
  px(ctx, x, y + 10, 6, 15, palette.sofaShadow);
  px(ctx, x + 50, y + 10, 6, 15, palette.sofaShadow);
  // 抱枕
  px(ctx, x + 8, y + 8, 9, 8, palette.sofaPillow);

  // 懒人沙发旁边的像素橘猫（摇尾巴）
  const cx = x + 36;
  const cy = y + 8;
  px(ctx, cx, cy + 4, 12, 8, "#f97316");
  px(ctx, cx + 2, cy, 8, 6, "#fb923c");
  // 猫耳
  px(ctx, cx + 2, cy - 2, 2, 2, "#ea580c");
  px(ctx, cx + 8, cy - 2, 2, 2, "#ea580c");
  // 闭眼打盹
  px(ctx, cx + 3, cy + 2, 2, 1, "#431407");
  px(ctx, cx + 7, cy + 2, 2, 1, "#431407");
  // 摇摆尾巴
  const tailSwing = (frameTick >> 4) % 2 === 0 ? -2 : 2;
  px(ctx, cx + 12, cy + 7 + tailSwing, 4, 3, "#ea580c");
}

export function drawWaterCooler(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  palette: ThemePalette,
): void {
  px(ctx, x + 4, y, 14, 12, "#60a5fa");
  px(ctx, x + 6, y + 2, 4, 6, "#bfdbfe");
  px(ctx, x + 2, y + 12, 18, 22, "#e2e8f0");
  px(ctx, x + 4, y + 18, 14, 6, palette.metalDark);
  px(ctx, x + 6, y + 20, 4, 2, "#38bdf8");
  px(ctx, x + 12, y + 20, 4, 2, "#ef4444");
}

export function drawPottedPlant(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  palette: ThemePalette,
): void {
  px(ctx, x + 4, y + 14, 12, 10, palette.potTerracotta);
  px(ctx, x + 2, y + 12, 16, 3, palette.potTerracotta);
  px(ctx, x + 6, y + 4, 8, 9, palette.leafDark);
  px(ctx, x + 2, y + 6, 6, 5, palette.leafLight);
  px(ctx, x + 12, y + 5, 6, 5, palette.leafLight);
  px(ctx, x + 8, y, 4, 5, palette.leafLight);
}

export function drawGardenTree(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  palette: ThemePalette,
): void {
  px(ctx, x + 14, y + 32, 8, 14, palette.shadowRgba);
  px(ctx, x + 13, y + 24, 10, 16, palette.woodDark);
  px(ctx, x + 4, y + 8, 28, 20, palette.leafDark);
  px(ctx, x + 8, y + 2, 20, 18, palette.leafLight);
  px(ctx, x, y + 12, 10, 12, palette.leafDark);
  px(ctx, x + 26, y + 12, 10, 12, palette.leafDark);
}

export function drawGardenBench(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  palette: ThemePalette,
): void {
  px(ctx, x + 2, y + 18, 46, 5, palette.shadowRgba);
  px(ctx, x + 4, y, 42, 4, palette.woodLight);
  px(ctx, x + 4, y + 6, 42, 4, palette.woodLight);
  px(ctx, x + 2, y + 11, 46, 6, palette.woodDark);
  px(ctx, x + 6, y + 17, 4, 5, palette.metalDark);
  px(ctx, x + 40, y + 17, 4, 5, palette.metalDark);
}

export function drawStreetLamp(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  palette: ThemePalette,
): void {
  px(ctx, x + 5, y + 6, 4, 34, palette.metalDark);
  px(ctx, x + 2, y + 38, 10, 4, palette.metalDark);
  px(ctx, x + 1, y, 12, 8, "#334155");
  px(
    ctx,
    x + 3,
    y + 2,
    8,
    4,
    palette.theme === "dark" ? "#fde047" : "#e2e8f0",
  );
  if (palette.theme === "dark") {
    ctx.fillStyle = palette.lampGlow;
    ctx.beginPath();
    ctx.arc(x + 7, y + 6, 36, 0, Math.PI * 2);
    ctx.fill();
  }
}

function fitLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) {
    return [];
  }
  const lines: string[] = [];
  let current = "";
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i] ?? "";
    const test = current + ch;
    if (ctx.measureText(test).width > maxWidth && current.length > 0) {
      lines.push(current);
      if (lines.length >= maxLines) {
        const last = lines[lines.length - 1] ?? "";
        lines[lines.length - 1] =
          last.length > 1 ? `${last.slice(0, last.length - 1)}…` : last;
        return lines;
      }
      current = ch;
    } else {
      current = test;
    }
  }
  if (current.length > 0 && lines.length < maxLines) {
    lines.push(current);
  }
  return lines;
}

/**
 * 在所有角色、家具、门框绘制完成后，于第 5 层统一绘制所有智能体气泡，绝不被遮挡。
 */
export function drawAgentBubble(
  ctx: CanvasRenderingContext2D,
  anchorX: number,
  anchorY: number,
  canvasWidth: number,
  canvasHeight: number,
  agent: AgentSnapshot,
  isReturning: boolean,
  palette: ThemePalette,
): void {
  ctx.save();
  ctx.font = '11px "Microsoft YaHei", "PingFang SC", system-ui, sans-serif';
  ctx.textBaseline = "top";

  const isAlert = isReturning || agent.bubble.mode === "alert";
  const isLounge = !isAlert && agent.bubble.mode === "lounge";

  const bg = isAlert
    ? palette.bubbleAlertBg
    : isLounge
      ? palette.bubbleLoungeBg
      : palette.bubbleWorkBg;
  const border = isAlert
    ? palette.bubbleAlertBorder
    : isLounge
      ? palette.bubbleLoungeBorder
      : palette.bubbleWorkBorder;

  const isNarrow = canvasWidth < 640;
  const maxHalfW = Math.max(146, Math.floor((canvasWidth - 28) / 2));
  const boxW = isNarrow
    ? maxHalfW
    : isAlert
      ? 168
      : isLounge
        ? 164
        : 188;
  const padX = 7;
  const padY = 5;
  const innerW = boxW - padX * 2;

  const rows: Array<{ tag: string; tagBg: string; text: string }> = [];

  if (isAlert) {
    rows.push({
      tag: "!",
      tagBg: "#e11d48",
      text: `${agent.role}：${agent.bubble.loungeText || "收到新活动！小跑回工位"}`,
    });
  } else if (isLounge) {
    rows.push({
      tag: agent.role,
      tagBg: "#d97706",
      text: agent.bubble.loungeText || "离开工位休息中…",
    });
  } else {
    rows.push({
      tag: "IN",
      tagBg: "#0284c7",
      text: agent.bubble.inText || "等待指令",
    });
    if (agent.bubble.toolText) {
      rows.push({
        tag: "TL",
        tagBg: "#d97706",
        text: agent.bubble.toolText,
      });
    }
    rows.push({
      tag: "OUT",
      tagBg: "#059669",
      text: agent.bubble.outText || "处理中…",
    });
  }

  // 计算每行实际绘制高度
  const headerH = isLounge || isAlert ? 0 : 15;
  const lineH = 14;
  const prepared: Array<{ tag: string; tagBg: string; lines: string[] }> = [];
  let bodyH = 0;

  for (const r of rows) {
    const tagW = Math.min(54, Math.ceil(ctx.measureText(r.tag).width) + 10);
    const lines = fitLines(
      ctx,
      r.text,
      innerW - tagW - 4,
      isLounge || isAlert ? 2 : 1,
    );
    const safeLines = lines.length > 0 ? lines : [r.text.slice(0, 12)];
    prepared.push({ tag: r.tag, tagBg: r.tagBg, lines: safeLines });
    bodyH += safeLines.length * lineH + 2;
  }

  const boxH = padY * 2 + headerH + bodyH;
  const minX = 6;
  const maxX = Math.max(minX, canvasWidth - boxW - 6);
  const bx = Math.round(Math.min(maxX, Math.max(minX, anchorX - boxW / 2)));
  const minY = 6;
  const maxY = Math.max(minY, canvasHeight - boxH - 10);
  const by = Math.round(Math.min(maxY, Math.max(minY, anchorY - boxH - 34)));

  // 像素阴影与框体
  px(ctx, bx + 2, by + 2, boxW, boxH, palette.shadowRgba);
  px(ctx, bx, by, boxW, boxH, border);
  px(ctx, bx + 2, by + 2, boxW - 4, boxH - 4, bg);

  // 小三角指针
  const tipX = Math.round(Math.min(bx + boxW - 12, Math.max(bx + 12, anchorX)));
  px(ctx, tipX - 4, by + boxH - 2, 8, 4, border);
  px(ctx, tipX - 2, by + boxH - 2, 4, 3, bg);

  let cursorY = by + padY;

  if (headerH > 0) {
    ctx.fillStyle = palette.bubbleSubText;
    ctx.font = 'bold 10px "Microsoft YaHei", "PingFang SC", system-ui, sans-serif';
    ctx.fillText(agent.role, bx + padX, cursorY);
    cursorY += headerH;
    ctx.font = '11px "Microsoft YaHei", "PingFang SC", system-ui, sans-serif';
  }

  for (const item of prepared) {
    const tagW = Math.min(54, Math.ceil(ctx.measureText(item.tag).width) + 8);
    px(ctx, bx + padX, cursorY + 1, tagW, 12, item.tagBg);
    ctx.fillStyle = "#ffffff";
    ctx.font = 'bold 9px "Microsoft YaHei", "PingFang SC", system-ui, sans-serif';
    ctx.fillText(item.tag, bx + padX + 4, cursorY + 2, tagW - 6);

    ctx.fillStyle = palette.bubbleText;
    ctx.font = '11px "Microsoft YaHei", "PingFang SC", system-ui, sans-serif';
    for (let li = 0; li < item.lines.length; li += 1) {
      ctx.fillText(
        item.lines[li] ?? "",
        bx + padX + tagW + 4,
        cursorY + li * lineH,
        innerW - tagW - 4,
      );
    }
    cursorY += item.lines.length * lineH + 2;
  }

  ctx.restore();
}
