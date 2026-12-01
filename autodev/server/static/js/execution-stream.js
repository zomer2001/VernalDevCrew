import { esc, ROLE_NAMES } from "./api.js";

export const DISPLAY_STATES = {
  RUNNING: {
    key: "RUNNING",
    label: "正在执行",
    tone: "running",
    hint: "当前阶段正在运行，进展与输出将自动增量同步。",
  },
  REWORKING: {
    key: "REWORKING",
    label: "自动修正中",
    tone: "reworking",
    hint: "校验发现产物需调整，系统正在同一运行内自动返工修正。",
  },
  WAITING_DECISION: {
    key: "WAITING_DECISION",
    label: "等待你决定",
    tone: "waiting",
    hint: "当前阶段已有明确结果或待确认项，确认后继续推进。",
  },
  REWORK_EXHAUSTED: {
    key: "REWORK_EXHAUSTED",
    label: "自动修正已暂停",
    tone: "exhausted",
    hint: "已达自动修正次数上限，请根据具体发现补充说明或调整规格后再继续。",
  },
  EXECUTION_FAILED: {
    key: "EXECUTION_FAILED",
    label: "执行故障",
    tone: "failed",
    hint: "执行过程发生故障，核对原因后可直接重试当前步骤。",
  },
  DONE: {
    key: "DONE",
    label: "已完成",
    tone: "done",
    hint: "本阶段交付物已固化并满足放行条件。",
  },
};

export const FAILURE_CATEGORIES = {
  TRANSIENT_TECH_ERROR: "临时技术故障",
  ARTIFACT_DEFECT: "产物校验未通过",
  USER_DECISION_REQUIRED: "需要人工决策",
  ENV_OR_CONFLICT_BLOCKED: "环境、权限或文件冲突阻断",
};

export const STEP_LABELS = {
  intake: "整理需求",
  constitution: "建立项目约束",
  checklist: "检查规格质量",
  plan: "制定技术方案",
  tasks: "拆解实施任务",
  analyze: "核对交付一致性",
  clarify: "确认规格决策",
  lite_bundle: "轻量规划与工作包",
  std_spec: "规格起草与质量检查",
  std_plan: "方案设计与工作包编译",
  lite_delivery: "单包编码与验收交付",
};

export const RUN_STATUS_LABELS = {
  pending: "等待执行",
  queued: "排队中",
  ready: "就绪排队",
  blocked: "等待前置",
  running: "执行中",
  in_progress: "编码执行中",
  verifying: "自动验证中",
  reviewing: "独立审查中",
  awaiting_human_review: "待人工审查",
  succeeded: "执行完成",
  completed: "执行完成",
  approved: "已通过",
  merged: "已合入",
  failed: "执行失败",
  fused: "执行异常",
  cancelled: "已取消",
  waiting: "等待处理",
  waiting_approval: "等待签字",
  skipped: "已跳过",
};

export const POOL_LABELS = {
  local_runner: "本机执行器",
  public_docker: "公共 Docker",
  auto: "自动选择",
};

const TERMINAL_STATUSES = new Set(["succeeded", "completed", "failed", "cancelled"]);

export function isDocumentHidden() {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function pollIntervalMs({ terminal = false, hasMore = false, hidden = isDocumentHidden() } = {}) {
  if (hidden) {
    return terminal && !hasMore ? 45000 : 20000;
  }
  return terminal && !hasMore ? 15000 : 4000;
}

export function isTerminalRunStatus(status) {
  return TERMINAL_STATUSES.has(String(status || "").toLowerCase());
}

export function resolveDisplayState(mission, fallbackRunning = false) {
  if (!mission) {
    return {
      ...DISPLAY_STATES.WAITING_DECISION,
      category: null,
      categoryLabel: "",
      canRetryFailed: false,
    };
  }
  let key = mission.display_state || "";
  if (!DISPLAY_STATES[key]) {
    if (fallbackRunning || mission.state === "RUNNING") {
      key = "RUNNING";
    } else if (mission.state === "REWORK_STOPPED") {
      key = "REWORK_EXHAUSTED";
    } else if (mission.state === "REVIEW_BLOCKED" && mission.last_error) {
      key = "EXECUTION_FAILED";
    } else if (mission.state === "PUBLISHED") {
      key = "DONE";
    } else {
      key = "WAITING_DECISION";
    }
  }
  const base = DISPLAY_STATES[key] || DISPLAY_STATES.WAITING_DECISION;
  const category = mission.failure_category || null;
  const categoryLabel = category ? FAILURE_CATEGORIES[category] || category : "";
  return {
    ...base,
    category,
    categoryLabel,
    canRetryFailed: key === "EXECUTION_FAILED",
  };
}

export function renderDisplayStateBadge(info) {
  const meta = info && info.label ? info : DISPLAY_STATES.WAITING_DECISION;
  return `<span class="v-state-badge tone-${esc(meta.tone)}" data-display-state="${esc(meta.key)}"><i></i>${esc(meta.label)}</span>`;
}

export function mergeStreamItems(previous = [], nodes = []) {
  const items = new Map(previous.map((item) => [item.id, item]));
  for (const node of nodes || []) {
    for (const item of node.items || []) {
      items.set(item.id, item);
    }
  }
  return [...items.values()].sort((a, b) => (a.sequence || 0) - (b.sequence || 0)).slice(-1000);
}

export function fmtDurationSec(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return "";
  const total = Math.max(0, Math.floor(Number(sec)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} 时 ${m} 分`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}

function fmtTimeShort(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString("zh-CN", { hourCycle: "h23" }) : "";
}

function formatRichInline(text) {
  return esc(text || "").replace(/`([^`\n]+)`/g, "<code>$1</code>");
}

export function renderStreamItemHtml(item) {
  const ts = fmtTimeShort(item.timestamp);
  const tsHtml = ts ? `<time class="vst-time">${esc(ts)}</time>` : "";
  if (item.kind === "thought") {
    return `<div class="vst-item vst-thought">
      <div class="vst-item-head"><span class="vst-badge thought">思考</span><span class="vst-item-title">${esc(item.title || "模型思考")}</span>${tsHtml}</div>
      <div class="vst-prose">${formatRichInline(item.body)}</div>
    </div>`;
  }
  if (item.kind === "message") {
    return `<div class="vst-item vst-message">
      <div class="vst-item-head"><span class="vst-badge message">进展</span><span class="vst-item-title">${esc(item.title || "智能体汇报")}</span>${tsHtml}</div>
      <div class="vst-prose">${formatRichInline(item.body)}</div>
    </div>`;
  }
  if (item.kind === "tool") {
    const st = item.status || "";
    const stCls = st === "failed" ? "err" : st === "in_progress" ? "running" : "ok";
    const stTxt = st === "failed" ? "失败" : st === "in_progress" ? "执行中" : st === "completed" || st === "succeeded" ? "已完成" : "已记录";
    return `<details class="vst-item vst-tool">
      <summary class="vst-tool-sum">
        <span class="vst-tool-left">
          <span class="vst-badge tool">⌘</span>
          <span class="vst-tool-title">${esc(item.title || "执行命令")}</span>
        </span>
        <span class="vst-tool-right">
          <span class="vst-mini-pill ${stCls}">${stTxt}</span>
          ${tsHtml}
        </span>
      </summary>
      <pre class="vst-code">${esc(item.body || "")}</pre>
    </details>`;
  }
  if (item.kind === "stdout" || item.kind === "stderr") {
    const lines = (item.body || "").split("\n");
    const isErr = item.kind === "stderr";
    if (lines.length <= 6 && (item.body || "").length <= 420) {
      return `<div class="vst-item ${isErr ? "vst-stderr" : "vst-stdout"}">
        <div class="vst-item-head"><span class="vst-badge ${isErr ? "err" : "stdout"}">${isErr ? "诊断" : "输出"}</span><span class="vst-item-title">${esc(item.title || "终端输出")}</span>${tsHtml}</div>
        <pre class="vst-code compact">${esc(item.body || "")}</pre>
      </div>`;
    }
    return `<details class="vst-item ${isErr ? "vst-stderr" : "vst-stdout"}">
      <summary class="vst-tool-sum">
        <span class="vst-tool-left">
          <span class="vst-badge ${isErr ? "err" : "stdout"}">${isErr ? "诊断" : "输出"}</span>
          <span class="vst-tool-title">${esc(item.title || "终端输出")}（${lines.length} 行）</span>
        </span>
        <span class="vst-tool-right">${tsHtml}</span>
      </summary>
      <pre class="vst-code">${esc(item.body || "")}</pre>
    </details>`;
  }
  return `<div class="vst-item vst-system">
    <div class="vst-item-head"><span class="vst-badge system">平台</span><span class="vst-item-title">${esc(item.title || "系统")}</span>${tsHtml}</div>
    <div class="vst-sys-body">${esc(item.body || "")}</div>
  </div>`;
}

function describeActivity(items, nowMs = Date.now()) {
  const recent = items.filter((item) => item.kind !== "system");
  const last = recent.at(-1) || items.at(-1);
  if (!last) {
    return { text: "等待首条活动记录", stale: false };
  }
  const ts = Date.parse(last.timestamp || "");
  if (!Number.isFinite(ts)) {
    return { text: "已有活动记录，时间未上报", stale: false };
  }
  const age = Math.max(0, Math.floor((nowMs - ts) / 1000));
  return {
    text: `最近活动在 ${age} 秒前`,
    stale: age >= 60,
  };
}

function nodeTone(status, reworkCount = 0) {
  const s = String(status || "pending").toLowerCase();
  if (s === "succeeded" || s === "completed" || s === "approved" || s === "merged") return "done";
  if (s === "failed" || s === "cancelled" || s === "fused") return "failed";
  if (s === "waiting_approval" || s === "awaiting_human_review") return "waiting";
  if (s === "running" || s === "waiting" || s === "in_progress" || s === "verifying" || s === "reviewing") {
    return reworkCount > 0 ? "reworking" : "running";
  }
  return "idle";
}

/**
 * 统一三层执行实况流渲染函数：
 * Layer 1：阶段与前置/当前节点轨迹
 * Layer 2：当前智能体卡片（岗位、执行器、模型、返工轮次，并严格分离已运行时长、最近活动时间与连接状态）
 * Layer 3：实时动作流（默认最近 3 条非系统记录，可折叠查看完整记录与历史运行切换）
 */
export function renderExecutionStreamHtml(model, opts = {}) {
  const {
    detailsId = "ves-details",
    runSelectId = "",
    expanded = false,
    requestedRun = "",
    emptyText = "执行记录会在任务派发后显示",
    nowMs = Date.now(),
    compact = false,
    hideStageHeader = false,
  } = opts;

  const nodes = Array.isArray(model?.nodes) ? model.nodes : [];
  const items = Array.isArray(model?.items) ? model.items : mergeStreamItems([], nodes);
  const runs = Array.isArray(model?.runs) ? model.runs : [];
  const hasPayload = Boolean(model?.selected || model?.runId || nodes.length || items.length);

  if (!hasPayload) {
    return `<div class="ves-empty" aria-live="polite">${esc(model?.error || emptyText)}</div>`;
  }

  const stageTitle = STEP_LABELS[model.step] || model.stepTitle || model.step || "当前执行";
  const statusKey = String(model.runStatus || "").toLowerCase();
  const statusLabel = RUN_STATUS_LABELS[statusKey] || model.runStatus || "状态待同步";

  const activeNode = nodes.find((n) => ["running", "waiting", "waiting_approval", "failed"].includes(String(n.status || "").toLowerCase())) || nodes.at(-1) || null;
  const maxRework = nodes.reduce((acc, n) => Math.max(acc, Number(n.rework_count ?? n.reworkCount ?? 0)), Number(model.round || 0));
  const roundLabel = maxRework > 0 ? `返工第 ${maxRework} 轮` : "首次执行";

  const roleLabel = ROLE_NAMES[model.role] || model.role || (activeNode?.title || "研发智能体");
  const poolLabel = POOL_LABELS[model.pool] || model.pool || "";
  const executorLabel = model.executor || activeNode?.provider || "";
  const modelLabel = model.model || activeNode?.model || "";
  const runtimeParts = [poolLabel, [executorLabel, modelLabel].filter(Boolean).join(" / ")].filter(Boolean).join(" · ");

  const elapsedSec = Number.isFinite(model.elapsedSec)
    ? model.elapsedSec
    : Number.isFinite(model.timing?.wallMs)
      ? Math.round(model.timing.wallMs / 1000)
      : Number.isFinite(activeNode?.elapsed_sec)
        ? activeNode.elapsed_sec
        : null;
  const elapsedText = elapsedSec !== null ? `已用 ${fmtDurationSec(elapsedSec)}` : "耗时未上报";

  const activity = describeActivity(items, nowMs);
  const connUnavailable = Boolean(model.error || model.connection === "unavailable");
  const connText = connUnavailable
    ? `执行服务暂不可同步${model.error ? `（${model.error}）` : ""}`
    : "执行服务已同步";

  const layer1Nodes = nodes.length
    ? `<div class="ves-nodes" aria-label="阶段节点进度">${nodes
        .map((n) => {
          const rw = Number(n.rework_count ?? n.reworkCount ?? 0);
          const nStatusKey = String(n.status || "pending").toLowerCase();
          const tone = nodeTone(nStatusKey, rw);
          const attemptTxt = rw > 0 ? `返工 ${rw}` : n.attempt && Number(n.attempt) > 1 ? `第 ${Number(n.attempt)} 次` : "";
          return `<span class="ves-node-pill tone-${tone}"><i></i><span>${esc(n.title || n.id)}</span><em class="ves-node-st">${esc(RUN_STATUS_LABELS[nStatusKey] || n.status || "待执行")}${attemptTxt ? ` · ${esc(attemptTxt)}` : ""}</em></span>`;
        })
        .join("")}</div>`
    : "";

  const layer1Html =
    hideStageHeader && !layer1Nodes
      ? ""
      : `<div class="ves-layer ves-layer-stage">
      ${
        hideStageHeader
          ? ""
          : `<div class="ves-stage-head">
        <strong class="ves-stage-title">${esc(stageTitle)}</strong>
        <span class="ves-status-chip tone-${nodeTone(statusKey, maxRework)}">${esc(statusLabel)}</span>
      </div>`
      }
      ${layer1Nodes}
    </div>`;

  const runSelector =
    runSelectId && runs.length > 0
      ? `<label class="ves-run-picker"><span>执行记录</span><select id="${esc(runSelectId)}"><option value="">跟随最新执行</option>${runs
          .map(
            (r) =>
              `<option value="${esc(r.run_id)}" ${requestedRun === r.run_id ? "selected" : ""}>${esc(STEP_LABELS[r.step] || r.step)} · ${
                r.round ? `返工第 ${Number(r.round)} 轮` : "首次执行"
              } · ${esc(String(r.run_id).slice(0, 14))}</option>`
          )
          .join("")}</select></label>`
      : "";

  const recentNonSys = items.filter((item) => item.kind !== "system");
  const latestFeed = recentNonSys.slice(-3);
  const activeHint =
    !latestFeed.length && !isTerminalRunStatus(statusKey) && !["approved", "merged"].includes(statusKey)
      ? `<div class="ves-feed-empty">已接入实时流，等待智能体输出首条动作…</div>`
      : !latestFeed.length
        ? `<div class="ves-feed-empty">本次运行无更多动作摘要，可展开下方完整记录核查。</div>`
        : latestFeed.map(renderStreamItemHtml).join("");

  return `<div class="ves-root ${compact ? "is-compact" : ""}" aria-live="polite" data-stream-status="${esc(statusKey || "unknown")}">
    ${layer1Html}

    <div class="ves-layer ves-layer-agent">
      <div class="ves-agent-top">
        <div class="ves-agent-id">
          <strong>${esc(roleLabel)}</strong>
          ${runtimeParts ? `<span class="ves-agent-runtime">${esc(runtimeParts)}</span>` : ""}
        </div>
        <span class="ves-round-pill ${maxRework > 0 ? "is-rework" : ""}">${esc(roundLabel)}</span>
      </div>
      <div class="ves-facts" role="list">
        <span class="ves-fact" role="listitem"><em>运行耗时</em><strong>${esc(elapsedText)}</strong></span>
        <span class="ves-fact ${activity.stale ? "is-quiet" : ""}" role="listitem"><em>最近活动</em><strong>${esc(activity.text)}</strong></span>
        <span class="ves-fact ${connUnavailable ? "is-offline" : "is-online"}" role="listitem"><em>连接状态</em><strong>${esc(connText)}</strong></span>
      </div>
    </div>

    <div class="ves-layer ves-layer-feed">
      ${runSelector}
      <div class="vst-feed ves-feed-recent">${activeHint}</div>
      <details id="${esc(detailsId)}" class="ves-details" ${expanded ? "open" : ""}>
        <summary>查看完整执行记录与平台日志（${items.length} 条${items.length === 1000 ? "，最近记录" : ""}）</summary>
        <div class="vst-feed ves-feed-all">${expanded ? items.map(renderStreamItemHtml).join("") : ""}</div>
      </details>
    </div>
  </div>`;
}
