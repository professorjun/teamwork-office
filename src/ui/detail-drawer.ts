import { redactText } from "../shared/redactor.ts";
import type {
  AgentLogDirection,
  AgentSnapshot,
  AgentState,
  LoungeSpot,
} from "../shared/types.ts";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatStateLabel(state: AgentState): string {
  switch (state) {
    case "THINKING":
      return "思考推理中";
    case "TOOL_CALLING":
      return "调用工具中";
    case "WORKING":
      return "工位工作中";
    case "RETURNING":
      return "跑回工位中";
    case "LOUNGING":
      return "茶水间摸鱼";
    case "GARDEN_WALKING":
      return "室外花园散步";
    case "IDLE":
      return "空闲待命";
  }
}

function formatSpotLabel(spot: LoungeSpot | null, deskIndex: number | null): string {
  if (deskIndex !== null) {
    return `主办公区 · 工位 #${deskIndex + 1}`;
  }
  switch (spot) {
    case "coffee_machine":
      return "茶水间 · 咖啡机旁";
    case "sofa_cat":
      return "茶水间 · 沙发撸猫角";
    case "garden_path":
      return "室外花园 · 林荫石板路";
    case "garden_bench":
      return "室外花园 · 木长椅";
    default:
      return "休闲待命区";
  }
}

function formatDuration(durationMs: number | null, status: string): string {
  if (durationMs === null) {
    return status === "RUNNING" ? "进行中…" : "—";
  }
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }
  return `${(durationMs / 1000).toFixed(2)}s`;
}

function formatTimestamp(ts: number): string {
  try {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  } catch {
    return "";
  }
}

function directionLabel(dir: AgentLogDirection): string {
  switch (dir) {
    case "IN":
      return "输入 IN";
    case "OUT":
      return "输出 OUT";
    case "TOOL":
      return "工具 TOOL";
    case "ERROR":
      return "异常 ERR";
    case "SYSTEM":
      return "系统 SYS";
  }
}

export class DetailDrawer {
  private readonly container: HTMLElement;
  private readonly onClose: () => void;
  private currentAgent: AgentSnapshot | null = null;
  private redactEnabled = false;

  constructor(container: HTMLElement, onClose: () => void) {
    this.container = container;
    this.onClose = onClose;
    this.container.addEventListener("click", (event) => {
      const target = event.target;
      if (target instanceof HTMLElement && target.dataset["action"] === "close-drawer") {
        this.close();
      }
    });
  }

  open(agent: AgentSnapshot, redactEnabled: boolean): void {
    this.currentAgent = agent;
    this.redactEnabled = redactEnabled;
    this.container.classList.add("open");
    this.container.setAttribute("aria-hidden", "false");
    this.render();
  }

  update(agent: AgentSnapshot | null, redactEnabled: boolean): void {
    this.redactEnabled = redactEnabled;
    if (!agent) {
      return;
    }
    this.currentAgent = agent;
    if (this.container.classList.contains("open")) {
      this.render();
    }
  }

  setRedact(redactEnabled: boolean): void {
    this.redactEnabled = redactEnabled;
    if (this.currentAgent && this.container.classList.contains("open")) {
      this.render();
    }
  }

  close(): void {
    this.currentAgent = null;
    this.container.classList.remove("open");
    this.container.setAttribute("aria-hidden", "true");
    this.onClose();
  }

  isOpen(): boolean {
    return this.container.classList.contains("open");
  }

  getSelectedAgentId(): string | null {
    return this.currentAgent?.id ?? null;
  }

  private render(): void {
    const agent = this.currentAgent;
    if (!agent) {
      this.container.innerHTML = "";
      return;
    }

    const r = (text: string) => redactText(text, this.redactEnabled);
    const role = escapeHtml(r(agent.role));
    const typeName = escapeHtml(r(agent.typeName));
    const stateLabel = escapeHtml(formatStateLabel(agent.state));
    const spotLabel = escapeHtml(formatSpotLabel(agent.loungeSpot, agent.deskIndex));
    const modelLabel = escapeHtml(agent.model ? r(agent.model) : "未知模型");
    const kindBadge = agent.isRoot ? "主控智能体" : "子代理";
    const stateClass = agent.logicalActive ? "badge-active" : "badge-lounge";

    const tracesHtml =
      agent.toolTraces.length === 0
        ? `<div class="drawer-empty">暂无工具调用轨迹</div>`
        : agent.toolTraces
            .slice()
            .reverse()
            .map((t) => {
              const tName = escapeHtml(r(t.name));
              const tArgs = escapeHtml(r(t.argsSummary || "无参数"));
              const dur = escapeHtml(formatDuration(t.durationMs, t.status));
              const statusText =
                t.status === "RUNNING"
                  ? "运行中"
                  : t.status === "ERROR"
                    ? "失败"
                    : "完成";
              const statusCls =
                t.status === "RUNNING"
                  ? "trace-running"
                  : t.status === "ERROR"
                    ? "trace-error"
                    : "trace-done";
              const errHtml = t.error
                ? `<div class="trace-err">${escapeHtml(r(t.error))}</div>`
                : "";
              return `
                <div class="trace-item">
                  <div class="trace-head">
                    <span class="trace-name">${tName}</span>
                    <span class="trace-meta">
                      <span class="trace-status ${statusCls}">${statusText}</span>
                      <span class="trace-dur">${dur}</span>
                    </span>
                  </div>
                  <div class="trace-args">${tArgs}</div>
                  ${errHtml}
                </div>
              `;
            })
            .join("");

    const logsHtml =
      agent.logs.length === 0
        ? `<div class="drawer-empty">暂无输入输出日志流</div>`
        : agent.logs
            .slice()
            .reverse()
            .map((entry) => {
              const dirCls = `dir-${entry.direction.toLowerCase()}`;
              const dirText = escapeHtml(directionLabel(entry.direction));
              const tsText = escapeHtml(formatTimestamp(entry.timestamp));
              const summaryText = escapeHtml(r(entry.summary));
              const detailText = escapeHtml(r(entry.detail));
              const toolBadge = entry.toolName
                ? `<span class="log-tool">${escapeHtml(r(entry.toolName))}</span>`
                : "";
              return `
                <div class="log-item">
                  <div class="log-head">
                    <span class="log-dir ${dirCls}">${dirText}</span>
                    ${toolBadge}
                    <span class="log-time">${tsText}</span>
                  </div>
                  <div class="log-summary">${summaryText}</div>
                  ${
                    detailText && detailText !== summaryText
                      ? `<pre class="log-detail">${detailText}</pre>`
                      : ""
                  }
                </div>
              `;
            })
            .join("");

    this.container.innerHTML = `
      <div class="drawer-header">
        <div class="drawer-title-wrap">
          <div class="drawer-title-row">
            <h2 class="drawer-title">${role}</h2>
            <span class="drawer-kind">${kindBadge}</span>
          </div>
          <div class="drawer-subtitle">${typeName} · ${modelLabel}</div>
        </div>
        <button type="button" class="drawer-close-btn" data-action="close-drawer" title="关闭详情">✕</button>
      </div>
      <div class="drawer-body">
        <div class="drawer-status-row">
          <span class="state-badge ${stateClass}">${stateLabel}</span>
          <span class="spot-label">${spotLabel}</span>
        </div>

        <div class="token-grid">
          <div class="token-card">
            <div class="token-label">输入 Token</div>
            <div class="token-val">${agent.tokens.input.toLocaleString()}</div>
          </div>
          <div class="token-card">
            <div class="token-label">输出 Token</div>
            <div class="token-val">${agent.tokens.output.toLocaleString()}</div>
          </div>
          <div class="token-card">
            <div class="token-label">缓存读取</div>
            <div class="token-val">${agent.tokens.cacheRead.toLocaleString()}</div>
          </div>
        </div>

        <section class="drawer-section">
          <h3 class="section-title">工具调用轨迹与耗时 (${agent.toolTraces.length})</h3>
          <div class="trace-list">${tracesHtml}</div>
        </section>

        <section class="drawer-section">
          <h3 class="section-title">输入输出历史流 (${agent.logs.length})</h3>
          <div class="log-list">${logsHtml}</div>
        </section>
      </div>
    `;
  }
}
