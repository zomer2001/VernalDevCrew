import { $, actorName, api, esc, getActiveProjectId, projectQuerySuffix, toast } from "./api.js";
import {
  DISPLAY_STATES,
  POOL_LABELS,
  fmtDurationSec,
  isTerminalRunStatus,
  mergeStreamItems,
  pollIntervalMs,
  renderDisplayStateBadge,
  renderExecutionStreamHtml,
  renderStreamItemHtml,
  resolveDisplayState,
} from "./execution-stream.js";
import { mountMissionExecution, pollMissionExecution } from "./mission-execution.js";
import {
  bindOptionCardClicks,
  codepointLength,
  renderPreflightChecksHtml,
  renderQualityReviewHtml,
  renderQuestionCardHtml,
  renderWorkPackageBentoHtml,
} from "./missions.js";
import { computeFiveStepStatuses, describeGateState, renderFiveStepSpine } from "./pipeline.js";

export { renderStreamItemHtml };

const MILESTONE_STATUS_CN = {
  PENDING: "进行中",
  INTEGRATING: "集成验证中",
  AWAITING_MERGE: "待验收交付",
  MERGED: "已交付",
  FAILED: "集成失败",
};

const FALLBACK_EVENT_TITLES = {
  "agent.message": "智能体进展",
  "agent.command": "执行命令",
  "agent.file": "文件变更",
  "agent.warning": "运行提醒",
  "task.started": "任务启动",
  "task.completed": "任务完成",
  "task.approved": "任务通过",
  "task.failed": "任务失败",
  "task.fused": "任务异常挂起",
};

const TASK_STATUS_CN = {
  BLOCKED: "等待前置",
  READY: "就绪排队",
  IN_PROGRESS: "编码执行中",
  VERIFYING: "自动验证中",
  REVIEWING: "独立审查中",
  AWAITING_HUMAN_REVIEW: "待人工审查",
  APPROVED: "已通过",
  MERGED: "已合入",
  FUSED: "执行异常",
  CANCELLED: "已取消",
};

const dd = {
  projectId: "",
  processData: null,
  specData: null,
  specFetchedAt: 0,
  specLoading: false,
  selectedStepId: null,
  userPinnedStep: false,
  selectedFeatureId: "",
  creatingMission: false,
  goalDraft: "",
  editingBrief: false,
  answerDrafts: new Map(),
  prereqDrafts: new Map(),
  preflightEvidence: null,
  focusedTaskId: "",
  userPickedTask: false,
  taskStreamExpanded: new Set(),
  streamCache: new Map(), // taskId -> { data, items, after, runId, fetchedAt, nextPollAt, loading, error }
  planDoc: null,
  planLoading: false,
  lastState: null,
  lastLive: null,
  opts: {},
};

function currentMission() {
  const list = dd.specData?.missions || [];
  if (!list.length) return null;
  if (dd.creatingMission) return null;
  if (dd.selectedFeatureId) {
    const found = list.find((m) => m.feature_id === dd.selectedFeatureId);
    if (found) return found;
  }
  return list[0];
}

function currentFeatureRecord(mission) {
  if (!mission) return null;
  return (dd.specData?.features || []).find((f) => f.feature_id === mission.feature_id) || null;
}

function latestPendingGate(processData, preferredGateIds = []) {
  const stages = processData?.stages || [];
  const candidates = [];
  for (const s of stages) {
    for (const g of s.gates || []) {
      const latest = new Map();
      for (const rec of g.records || []) {
        const key = `${rec.scope_type}:${rec.scope_id}`;
        if (!latest.has(key) || latest.get(key).round < rec.round) latest.set(key, rec);
      }
      for (const rec of latest.values()) {
        if (["PENDING", "STALE"].includes(rec.status) || (["PASSED", "WAIVED"].includes(rec.status) && rec.approval_valid === false)) {
          candidates.push({ stage: s, gate: g, rec });
        }
      }
    }
  }
  if (preferredGateIds.length) {
    const matched = candidates.find((c) => preferredGateIds.includes(c.gate.id));
    if (matched) return matched;
  }
  return candidates[0] || null;
}

function mapLegacyStageToFiveStep(stageId) {
  if (["define", "spec", "plan", "build", "deliver"].includes(stageId)) return stageId;
  if (stageId === "requirements") return "define";
  if (stageId === "architecture" || stageId === "detailed_design") return "plan";
  if (stageId === "implementation" || stageId === "testing") return "build";
  if (stageId === "code_review" || stageId === "integration_delivery") return "deliver";
  return "define";
}

function resolveDefaultStep(state, processData, mission) {
  const statuses = computeFiveStepStatuses(processData, state, mission);
  if (statuses.deliver === "WAITING" || statuses.deliver === "DONE") return "deliver";
  if (statuses.build === "ACTIVE" || statuses.build === "FAILED") return "build";
  if (statuses.plan === "WAITING" || statuses.plan === "ACTIVE") return "plan";
  if (statuses.spec === "WAITING" || statuses.spec === "FAILED" || statuses.spec === "ACTIVE") return "spec";
  if (statuses.define === "DONE" && statuses.spec === "DONE" && statuses.plan === "DONE") {
    return statuses.build === "DONE" ? "deliver" : "build";
  }
  return "define";
}

function ensureSpecData({ force = false } = {}) {
  const pid = getActiveProjectId();
  if (dd.specLoading) return;
  if (!force && dd.specData && Date.now() - dd.specFetchedAt < 3000) return;
  dd.specLoading = true;
  api("/vernal-api/specifications")
    .then((data) => {
      if (getActiveProjectId() !== pid) return;
      dd.specData = data;
      dd.specFetchedAt = Date.now();
      if (!dd.selectedFeatureId && data?.missions?.length) {
        dd.selectedFeatureId = data.missions[0].feature_id;
      }
      renderCurrent();
    })
    .catch(() => {})
    .finally(() => {
      dd.specLoading = false;
    });
}

function ensurePlanDoc() {
  const pid = getActiveProjectId();
  if (dd.planLoading || dd.planDoc !== null) return;
  dd.planLoading = true;
  api("/vernal-api/plan")
    .then((p) => {
      if (getActiveProjectId() !== pid) return;
      dd.planDoc = p || {};
      renderCurrent();
    })
    .catch(() => {
      dd.planDoc = {};
    })
    .finally(() => {
      dd.planLoading = false;
    });
}

export function setProcessData(processData) {
  dd.processData = processData;
  if (!dd.userPinnedStep && dd.lastState) {
    dd.selectedStepId = resolveDefaultStep(dd.lastState, processData, currentMission());
  }
  renderCurrent();
}

export function selectStage(stageId, { userInitiated = false } = {}) {
  if (!stageId) return;
  dd.selectedStepId = mapLegacyStageToFiveStep(stageId);
  if (userInitiated) dd.userPinnedStep = true;
  renderCurrent();
}

export function resetDrilldownProject() {
  dd.projectId = getActiveProjectId();
  dd.processData = null;
  dd.specData = null;
  dd.specFetchedAt = 0;
  dd.specLoading = false;
  dd.selectedStepId = null;
  dd.userPinnedStep = false;
  dd.selectedFeatureId = "";
  dd.creatingMission = false;
  dd.goalDraft = "";
  dd.editingBrief = false;
  dd.answerDrafts.clear();
  dd.prereqDrafts.clear();
  dd.preflightEvidence = null;
  dd.focusedTaskId = "";
  dd.userPickedTask = false;
  dd.taskStreamExpanded.clear();
  dd.streamCache.clear();
  dd.planDoc = null;
  dd.planLoading = false;
}

async function fetchTaskStream(taskId, { force = false, silent = false } = {}) {
  const pid = getActiveProjectId();
  const prev = dd.streamCache.get(taskId) || { items: [], after: 0, runId: "", nextPollAt: 0 };
  if (prev.loading) return;
  if (!force && prev.data && Date.now() < (prev.nextPollAt || 0)) return;

  dd.streamCache.set(taskId, { ...prev, loading: true });
  if (!silent && !prev.data) renderCurrent();

  try {
    const query = new URLSearchParams();
    if (prev.after > 0) query.set("after", String(prev.after));
    const qs = query.toString();
    const data = await api(`/vernal-api/tasks/${encodeURIComponent(taskId)}/stream${qs ? `?${qs}` : ""}`);
    if (getActiveProjectId() !== pid) return;
    const runChanged = prev.runId && data.run_id && prev.runId !== data.run_id;
    const baseItems = runChanged ? [] : prev.items || [];
    const items = mergeStreamItems(baseItems, data.nodes || []);
    const nextAfter = Number.isFinite(data.after) ? data.after : Math.max(prev.after || 0, ...items.map((i) => i.sequence || 0));
    const terminal = isTerminalRunStatus(data.run_status);
    dd.streamCache.set(taskId, {
      data,
      items,
      after: nextAfter,
      runId: data.run_id || prev.runId || "",
      fetchedAt: Date.now(),
      nextPollAt: Date.now() + pollIntervalMs({ terminal, hasMore: Boolean(data.has_more) }),
      loading: false,
      error: data.error || "",
    });
    renderCurrent();
  } catch (err) {
    if (getActiveProjectId() !== pid) return;
    dd.streamCache.set(taskId, {
      ...prev,
      loading: false,
      fetchedAt: Date.now(),
      nextPollAt: Date.now() + pollIntervalMs({ terminal: false, hasMore: false }),
      error: err.message,
    });
    if (!silent) renderCurrent();
  }
}

export function pollOpenTaskStreams() {
  if (!dd.lastState || dd.lastState.workspace_initialized === false) return;
  const mission = currentMission();
  if (mission && ["define", "spec", "plan"].includes(dd.selectedStepId || "")) {
    pollMissionExecution();
  }
  if (dd.selectedStepId !== "build") return;
  const tid = dd.focusedTaskId;
  if (!tid) return;
  const t = (dd.lastState.tasks || []).find((x) => x.task_id === tid);
  if (!t) return;
  if (["IN_PROGRESS", "VERIFYING", "REVIEWING", "FUSED"].includes(t.status)) {
    fetchTaskStream(tid, { force: false, silent: true });
  }
}

function renderCheckItem(label, statusText, tone = "idle") {
  return `<div class="v5-check-item">
    <span class="v5-check-dot tone-${tone}"></span>
    <span class="v5-check-label">${esc(label)}</span>
    <span class="v5-check-val tone-${tone}">${esc(statusText)}</span>
  </div>`;
}

function renderMissionSwitcher(missions, activeMission) {
  if (!missions || missions.length <= 1) return "";
  return `<div class="v5-mission-pick">
    <select id="v5-mission-select" aria-label="切换需求">
      ${missions
        .map(
          (m) =>
            `<option value="${esc(m.feature_id)}" ${activeMission && m.feature_id === activeMission.feature_id ? "selected" : ""}>${esc(
              m.brief.slice(0, 36)
            )}</option>`
        )
        .join("")}
      <option value="__new__" ${dd.creatingMission ? "selected" : ""}>+ 新增需求</option>
    </select>
  </div>`;
}

function renderRightMissionCards(stepId, state, mission, featObj) {
  const qr = mission?.quality_review || featObj?.quality_review || null;
  const specRev = featObj?.sources?.spec;
  const planRev = featObj?.sources?.plan;
  const tasks = state?.tasks || [];
  const blockingCount = (mission?.questions || []).filter((q) => q.status === "OPEN" && q.severity === "BLOCKING").length;
  const prereqCount = (mission?.prerequisites || []).length;
  const routeLabel =
    mission?.route?.clarity_level === "READY_LITE"
      ? "轻量双 Run"
      : mission?.route?.clarity_level
        ? "标准多包"
        : "待评估";

  let checksHtml = "";
  if (stepId === "define") {
    checksHtml = [
      renderCheckItem("研发目标", mission ? `第 ${mission.revision || 1} 版` : "待填写", mission ? "done" : "waiting"),
      renderCheckItem("关键决策", blockingCount > 0 ? `${blockingCount} 项待确认` : mission ? "无阻塞项" : "待评估", blockingCount > 0 ? "waiting" : mission ? "done" : "idle"),
      renderCheckItem("交付前置", prereqCount > 0 ? `${prereqCount} 项待核验` : "无阻断前置", prereqCount > 0 ? "waiting" : "done"),
      renderCheckItem("推荐通道", routeLabel, mission?.route ? "done" : "idle"),
    ].join("");
  } else if (stepId === "spec") {
    const crit = qr?.counts?.CRITICAL || 0;
    const warn = qr?.counts?.WARNING || 0;
    const gate = latestPendingGate(dd.processData, ["srs_approval"]);
    const gateInfo = gate ? describeGateState(gate.rec) : null;
    checksHtml = [
      renderCheckItem("功能规格", specRev ? `第 ${specRev.rev_no} 版` : "待生成", specRev ? "done" : "idle"),
      renderCheckItem(
        "质量检查",
        qr && qr.status !== "MISSING" ? `严重 ${crit} · 提醒 ${warn}` : "待检查",
        crit > 0 ? "failed" : qr?.is_current ? "done" : "idle"
      ),
      renderCheckItem(
        "规格门禁",
        gateInfo ? (gateInfo.canApprove ? "满足审批条件" : "待满足前置") : mission?.state === "PUBLISHED" || tasks.length ? "已批准" : "待进入",
        gateInfo?.canApprove ? "waiting" : tasks.length || mission?.state === "NEEDS_PLAN" || mission?.state === "READY_TO_PUBLISH" ? "done" : "idle"
      ),
      renderCheckItem("交付通道", routeLabel, mission?.route ? "done" : "idle"),
    ].join("");
  } else {
    const pkgCount = (mission?.packages || []).length || tasks.length;
    checksHtml = [
      renderCheckItem("技术方案", planRev ? `第 ${planRev.rev_no} 版` : state?.plan_summary ? "已生成" : "待生成", planRev || state?.plan_summary ? "done" : "idle"),
      renderCheckItem("工作包数量", pkgCount > 0 ? `${pkgCount} 个` : "待拆解", pkgCount > 0 ? "done" : "idle"),
      renderCheckItem("冻结状态", tasks.length > 0 ? "已冻结入库" : mission?.state === "READY_TO_PUBLISH" ? "待确认冻结" : "未冻结", tasks.length > 0 ? "done" : mission?.state === "READY_TO_PUBLISH" ? "waiting" : "idle"),
      renderCheckItem("里程碑", `${(state?.milestones || []).length} 个`, (state?.milestones || []).length ? "done" : "idle"),
    ].join("");
  }

  return `<aside class="v5-side-stack">
    <section class="v5-side-card">
      <div class="v5-side-head"><h3>本步交付物与检查点</h3></div>
      <div class="v5-check-list">${checksHtml}</div>
    </section>
    <section class="v5-side-card">
      <div class="v5-side-head"><h3>执行进展与返工轮次</h3></div>
      <div id="v5-mission-stream"></div>
    </section>
  </aside>`;
}

function renderStepDefine(state, mission, featObj) {
  const missions = dd.specData?.missions || [];
  const running = Boolean(dd.specData?.running || mission?.state === "RUNNING");
  const display = resolveDisplayState(mission, running);
  const blocking = (mission?.questions || []).filter((q) => q.status === "OPEN" && q.severity === "BLOCKING");
  const defaults = (mission?.questions || []).filter((q) => q.status === "AUTO_DEFAULTED");
  const prereqs = mission?.prerequisites || [];
  const showComposer = !mission || dd.creatingMission || dd.editingBrief;

  let bodyHtml = "";
  if (showComposer) {
    const initialVal = dd.editingBrief && mission ? dd.goalDraft || mission.brief : dd.goalDraft;
    bodyHtml = `
      <div class="v5-composer">
        <label class="v5-field-label" for="v5-goal-input">说明本轮研发目标、范围边界与验收方式</label>
        <textarea id="v5-goal-input" class="v5-goal-textarea" rows="8" maxlength="50000" placeholder="例如：新增项目导出接口，支持 JSON 与 CSV 两种格式，附带单元测试并在 2 秒内完成…">${esc(initialVal)}</textarea>
        <div class="v5-action-row">
          <button type="button" class="btn btn-primary btn-lg" id="v5-goal-submit" ${running ? "disabled" : ""}>${dd.editingBrief ? "保存修订并重新评估" : "保存并评估需求"}</button>
          ${dd.editingBrief || dd.creatingMission ? `<button type="button" class="btn btn-lg" id="v5-goal-cancel">取消</button>` : ""}
        </div>
      </div>`;
  } else {
    const alertHtml =
      mission.last_error || mission.blocker
        ? `<div class="v5-alert ${display.key === "REWORK_EXHAUSTED" ? "tone-exhausted" : "tone-failed"}" role="alert">
            ${display.categoryLabel ? `<strong>${esc(display.categoryLabel)}：</strong>` : ""}
            <span>${esc(mission.last_error || mission.blocker)}</span>
          </div>`
        : "";

    const questionsHtml = blocking.length
      ? `<div class="v5-section">
          <div class="v5-section-title">待确认的关键决策</div>
          <div class="vq-stack">
            ${blocking
              .map((q) =>
                renderQuestionCardHtml(q, {
                  currentAnswer: dd.answerDrafts.get(q.clarify_id)?.answer ?? q.answer ?? "",
                  currentSupplement: dd.answerDrafts.get(q.clarify_id)?.supplement ?? "",
                  idPrefix: "v5",
                })
              )
              .join("")}
          </div>
          <div class="v5-action-row">
            <button type="button" class="btn btn-primary btn-lg" id="v5-submit-answers" ${running ? "disabled" : ""}>确认回答并继续</button>
          </div>
        </div>`
      : "";

    const defaultsHtml = defaults.length
      ? `<details class="v5-well-details">
          <summary>已自动采用 ${defaults.length} 项低风险默认值（可按需修改）</summary>
          <div class="v5-well-details-body vq-stack">
            ${defaults
              .map((q) =>
                renderQuestionCardHtml(q, {
                  currentAnswer: dd.answerDrafts.get(q.clarify_id)?.answer ?? q.answer ?? "",
                  currentSupplement: dd.answerDrafts.get(q.clarify_id)?.supplement ?? "",
                  idPrefix: "v5",
                })
              )
              .join("")}
          </div>
        </details>`
      : "";

    const prereqHtml = prereqs.length
      ? `<div class="v5-section">
          <div class="v5-section-title">交付前置条件核验</div>
          ${prereqs
            .map(
              (p) => `<div class="v5-well v5-prereq-card">
                <strong>${esc(p.description)}</strong>
                <p class="muted">${esc(p.evidence_needed)}</p>
                <div class="inline-form">
                  <input type="text" data-v5-prereq="${esc(p.key)}" value="${esc(dd.prereqDrafts.get(p.key) || "")}" placeholder="填写实际核验结果或证据路径" />
                  <button type="button" class="btn btn-primary btn-sm" data-v5-prereq-save="${esc(p.key)}">提交核验</button>
                </div>
              </div>`
            )
            .join("")}
        </div>`
      : "";

    const repairFindingsHtml = (mission.repair?.findings || []).length
      ? `<div class="v5-alert tone-exhausted">
          <strong>自动修正已达上限（${Number(mission.repair.round || 0)} 轮）</strong>
          <ul>${mission.repair.findings.map((f) => `<li>${esc(f.message)}</li>`).join("")}</ul>
        </div>`
      : "";

    let primaryCta = "";
    if (!blocking.length && !prereqs.length) {
      if (display.canRetryFailed) {
        primaryCta = `<div class="v5-action-row">
          <button type="button" class="btn btn-primary btn-lg" id="v5-retry-failed" ${running ? "disabled" : ""}>重试当前步骤</button>
          <button type="button" class="btn btn-lg" id="v5-edit-brief">补充修订目标</button>
        </div>`;
      } else if (display.key === "REWORK_EXHAUSTED") {
        primaryCta = `<div class="v5-action-row">
          <button type="button" class="btn btn-primary btn-lg" id="v5-edit-brief">补充目标说明</button>
        </div>`;
      } else if (mission.state === "RUNNING" && !dd.specData?.running) {
        primaryCta = `<div class="v5-action-row">
          <button type="button" class="btn btn-primary btn-lg" id="v5-recover">核对执行记录并恢复</button>
        </div>`;
      } else if (["NEEDS_ASSESSMENT", "NEEDS_CHECKLIST", "NEEDS_PLAN"].includes(mission.state) && !running) {
        primaryCta = `<div class="v5-action-row">
          <button type="button" class="btn btn-primary btn-lg" id="v5-continue">开始需求评估</button>
          <button type="button" class="btn btn-lg" id="v5-edit-brief">编辑目标</button>
        </div>`;
      } else if (["WAITING_APPROVAL", "CHECKLIST_BLOCKED"].includes(mission.state)) {
        primaryCta = `<div class="v5-action-row">
          <button type="button" class="btn btn-primary btn-lg" data-v5-goto="spec">前往第 2 步审定规格 →</button>
        </div>`;
      } else if (["READY_TO_PUBLISH", "PUBLISHED"].includes(mission.state)) {
        primaryCta = `<div class="v5-action-row">
          <button type="button" class="btn btn-primary btn-lg" data-v5-goto="${(state.tasks || []).length ? "build" : "plan"}">${(state.tasks || []).length ? "查看开发与验证 →" : "前往第 3 步确认方案 →"}</button>
        </div>`;
      }
    }

    bodyHtml = `
      <div class="v5-well v5-brief-display">
        <div class="v5-well-label">当前研发目标</div>
        <p class="v5-brief-text">${esc(mission.brief)}</p>
      </div>
      ${alertHtml}
      ${repairFindingsHtml}
      ${questionsHtml}
      ${prereqHtml}
      ${defaultsHtml}
      ${primaryCta}
      ${dd.preflightEvidence && !dd.preflightEvidence.ready ? renderPreflightChecksHtml(dd.preflightEvidence) : ""}
    `;
  }

  return `<div class="v5-grid">
    <section class="v5-hero-card">
      <header class="v5-hero-head">
        <div class="v5-hero-title-wrap">
          <span class="v5-hero-step">01</span>
          <h2>明确需求</h2>
          ${mission && !dd.creatingMission ? renderDisplayStateBadge(display) : ""}
        </div>
        <div class="v5-hero-tools">
          ${renderMissionSwitcher(missions, mission)}
          ${mission && !showComposer && !running ? `<button type="button" class="btn btn-sm" id="v5-new-mission">+ 新增需求</button>` : ""}
        </div>
      </header>
      ${bodyHtml}
    </section>
    ${renderRightMissionCards("define", state, mission, featObj)}
  </div>`;
}

function renderStepSpec(state, mission, featObj) {
  const running = Boolean(dd.specData?.running || mission?.state === "RUNNING");
  const display = resolveDisplayState(mission, running);
  const specRev = featObj?.sources?.spec;
  const qr = mission?.quality_review || featObj?.quality_review || null;
  const gate = latestPendingGate(dd.processData, ["srs_approval"]);
  const gateInfo = gate ? describeGateState(gate.rec) : null;
  const isLite = Boolean(mission?.lite_revisions && Object.keys(mission.lite_revisions).length);
  const ca = mission?.config_alignment;

  let gateActionHtml = "";
  if (gate && gateInfo) {
    const blockerBtn =
      gateInfo.code === "OPEN_QUESTIONS" || gateInfo.code === "PREREQUISITES_UNVERIFIED"
        ? `<button type="button" class="btn btn-primary btn-lg" data-v5-goto="define">返回第 1 步处理</button>`
        : ["CHECKLIST_MISSING", "CHECKLIST_STALE", "CHECKLIST_FINDINGS_MISSING"].includes(gateInfo.code) && mission
          ? `<button type="button" class="btn btn-primary btn-lg" id="v5-continue" ${running ? "disabled" : ""}>执行规格质量检查</button>`
          : gateInfo.actionView
            ? `<button type="button" class="btn btn-lg" data-vdd-jump-view="${esc(gateInfo.actionView)}">${esc(gateInfo.actionLabel || "打开文档中心")}</button>`
            : "";

    gateActionHtml = `
      <div class="v5-gate-panel ${gateInfo.canApprove ? "is-ready" : "is-blocked"}" data-gate-blocker-code="${esc(gateInfo.code)}">
        <div class="v5-gate-copy">
          <strong>${esc(gate.gate.name)} · v${gate.rec.target_version || 0}</strong>
          <p class="muted">${esc(gateInfo.detail)}</p>
        </div>
        <div class="v5-action-row">
          ${
            gateInfo.canApprove
              ? `<button type="button" class="btn btn-primary btn-lg" data-v5-gate-pass="${gate.rec.record_id}" data-gate-round="${gate.rec.round}" data-gate-sha="${esc(gate.rec.target_sha || "")}">${isLite ? "批准规格并直接交付" : "批准规格并继续"}</button>`
              : blockerBtn
          }
          ${
            gateInfo.canWaive
              ? `<details class="v5-waive-disclosure">
                  <summary class="btn btn-lg">驳回 / 豁免</summary>
                  <div class="v5-waive-pop">
                    <textarea id="v5-gate-comment" rows="2" placeholder="填写豁免或驳回原因…"></textarea>
                    <div class="v5-action-row">
                      <button type="button" class="btn btn-sm" data-v5-gate-waive="${gate.rec.record_id}" data-gate-round="${gate.rec.round}" data-gate-sha="${esc(gate.rec.target_sha || "")}">确认豁免放行</button>
                      <button type="button" class="btn btn-sm btn-danger" data-v5-gate-reject="${gate.rec.record_id}" data-gate-round="${gate.rec.round}" data-gate-sha="${esc(gate.rec.target_sha || "")}">驳回修订</button>
                    </div>
                  </div>
                </details>`
              : ""
          }
        </div>
      </div>`;
  } else if (mission?.state === "NEEDS_CHECKLIST") {
    gateActionHtml = `<div class="v5-action-row"><button type="button" class="btn btn-primary btn-lg" id="v5-continue" ${running ? "disabled" : ""}>执行规格质量检查</button></div>`;
  } else if (display.canRetryFailed) {
    gateActionHtml = `<div class="v5-action-row"><button type="button" class="btn btn-primary btn-lg" id="v5-retry-failed" ${running ? "disabled" : ""}>重试当前步骤</button></div>`;
  } else if (["NEEDS_PLAN", "READY_TO_PUBLISH", "PUBLISHED"].includes(mission?.state) || (state.tasks || []).length) {
    gateActionHtml = `<div class="v5-action-row"><button type="button" class="btn btn-primary btn-lg" data-v5-goto="plan">前往第 3 步确认方案 →</button></div>`;
  }

  const alignHtml =
    ca && !ca.aligned && ca.can_convert_to_recommended
      ? `<div class="v5-well v5-align-bar">
          <span>${esc(ca.mismatch_reason || "推荐配置与当前项目配置不同。")}</span>
          <button type="button" class="btn btn-sm" id="v5-convert-profile" ${running ? "disabled" : ""}>切换至 ${esc(ca.recommended_preset)} / ${esc(ca.recommended_process)}</button>
        </div>`
      : "";

  const specBody = specRev
    ? `<div class="v5-well v5-doc-well">
        <div class="v5-well-head">
          <span>功能规格正文 · 第 ${specRev.rev_no} 版</span>
          <button type="button" class="btn btn-xs" data-vdd-jump-view="council">高级修订</button>
        </div>
        <pre class="v5-doc-pre">${esc(specRev.content_text)}</pre>
      </div>`
    : `<div class="v5-empty-well">尚未生成功能规格。请先在第 1 步填写需求并启动评估。<div class="v5-action-row"><button type="button" class="btn btn-primary" data-v5-goto="define">前往第 1 步明确需求</button></div></div>`;

  const litePackagesHtml =
    isLite && (mission?.packages || []).length
      ? `<div class="v5-section">
          <div class="v5-section-title">轻量单包交付预览（批准规格后直接启动）</div>
          ${renderWorkPackageBentoHtml(mission.packages)}
        </div>`
      : "";

  return `<div class="v5-grid">
    <section class="v5-hero-card">
      <header class="v5-hero-head">
        <div class="v5-hero-title-wrap">
          <span class="v5-hero-step">02</span>
          <h2>审定规格</h2>
          ${mission ? renderDisplayStateBadge(display) : ""}
        </div>
      </header>
      ${alignHtml}
      ${specBody}
      ${litePackagesHtml}
      ${renderQualityReviewHtml(qr, { id: "v5-quality-review" })}
      ${gateActionHtml}
      ${dd.preflightEvidence && !dd.preflightEvidence.ready ? renderPreflightChecksHtml(dd.preflightEvidence) : ""}
    </section>
    ${renderRightMissionCards("spec", state, mission, featObj)}
  </div>`;
}

function renderStepPlan(state, mission, featObj) {
  ensurePlanDoc();
  const running = Boolean(dd.specData?.running || mission?.state === "RUNNING" || state.planning);
  const display = resolveDisplayState(mission, running);
  const planRev = featObj?.sources?.plan;
  const packages = mission?.packages || [];
  const tasks = state.tasks || [];
  const summaryText = planRev?.content_text || dd.planDoc?.plan?.summary || state.plan_summary || "";

  const cardsSource = packages.length ? packages : tasks;
  const bentoHtml = cardsSource.length
    ? renderWorkPackageBentoHtml(cardsSource)
    : `<div class="v5-empty-well">尚未拆解可执行工作包。规格批准后将自动生成技术方案与工作包划分。</div>`;

  let ctaHtml = "";
  if (mission?.state === "NEEDS_PLAN" && !running) {
    ctaHtml = `<div class="v5-action-row"><button type="button" class="btn btn-primary btn-lg" id="v5-continue">生成技术方案与工作包</button></div>`;
  } else if (mission?.state === "READY_TO_PUBLISH" && !running) {
    ctaHtml = `<div class="v5-action-row"><button type="button" class="btn btn-primary btn-lg" id="v5-publish-packages">冻结工作包并进入开发</button></div>`;
  } else if (display.canRetryFailed) {
    ctaHtml = `<div class="v5-action-row"><button type="button" class="btn btn-primary btn-lg" id="v5-retry-failed" ${running ? "disabled" : ""}>重试当前步骤</button></div>`;
  } else if (state.status === "PLANNED" && !state.planning) {
    ctaHtml = `<div class="v5-action-row"><button type="button" class="btn btn-primary btn-lg" data-vdd-approve-start="1">批准方案并启动研发</button></div>`;
  } else if (state.status === "APPROVED" && tasks.length && !state.scheduler_running) {
    ctaHtml = `<div class="v5-action-row"><button type="button" class="btn btn-primary btn-lg" data-vdd-resume="1">启动研发交付</button></div>`;
  } else if (tasks.length) {
    ctaHtml = `<div class="v5-action-row"><button type="button" class="btn btn-primary btn-lg" data-v5-goto="build">前往第 4 步查看开发实况 →</button></div>`;
  }

  return `<div class="v5-grid">
    <section class="v5-hero-card">
      <header class="v5-hero-head">
        <div class="v5-hero-title-wrap">
          <span class="v5-hero-step">03</span>
          <h2>确认方案</h2>
          ${mission ? renderDisplayStateBadge(display) : ""}
        </div>
      </header>
      ${
        summaryText
          ? `<div class="v5-well v5-plan-well">
              <div class="v5-well-label">实施方案摘要</div>
              <pre class="v5-doc-pre compact">${esc(summaryText.slice(0, 4000))}</pre>
            </div>`
          : ""
      }
      <div class="v5-section">
        <div class="v5-section-title">工作包划分（${cardsSource.length} 项）</div>
        ${bentoHtml}
      </div>
      ${ctaHtml}
      ${dd.preflightEvidence && !dd.preflightEvidence.ready ? renderPreflightChecksHtml(dd.preflightEvidence) : ""}
    </section>
    ${renderRightMissionCards("plan", state, mission, featObj)}
  </div>`;
}

function resolveFocusedTask(tasks) {
  if (!tasks.length) return null;
  if (dd.userPickedTask && dd.focusedTaskId) {
    const found = tasks.find((t) => t.task_id === dd.focusedTaskId);
    if (found) return found;
  }
  const active = tasks.find((t) => ["IN_PROGRESS", "VERIFYING", "REVIEWING", "FUSED"].includes(t.status));
  const next = active || tasks.find((t) => t.status === "AWAITING_HUMAN_REVIEW") || tasks.find((t) => t.status === "READY") || tasks[0];
  dd.focusedTaskId = next?.task_id || "";
  return next || null;
}

function buildTaskStreamModel(task, runInfo, cache) {
  const data = cache?.data || null;
  const nodes = data?.nodes?.length ? data.nodes : runInfo?.nodes || [];
  let items = cache?.items?.length ? cache.items : mergeStreamItems([], nodes);
  if (!items.length && data?.fallback_events?.length) {
    items = data.fallback_events.slice(-20).map((ev, idx) => ({
      id: `fb-${ev.event_id || idx}`,
      sequence: ev.event_id || idx + 1,
      kind: ev.event_type === "agent.command" ? "tool" : ev.event_type === "agent.warning" ? "stderr" : "message",
      title: FALLBACK_EVENT_TITLES[ev.event_type] || "执行记录",
      body: ev.message || "",
      timestamp: ev.created_at || "",
    }));
  }
  return {
    selected: data || runInfo || (nodes.length ? { run_id: task.loopforge_run_id || "" } : null),
    runId: data?.run_id || runInfo?.run_id || task.loopforge_run_id || "",
    stepTitle: `${task.task_id} · ${task.title}`,
    role: task.role || "coder",
    pool: runInfo?.pool || "",
    executor: nodes.find((n) => n.provider)?.provider || "",
    model: nodes.find((n) => n.model)?.model || "",
    runStatus: data?.run_status || runInfo?.run_status || (task.status === "FUSED" ? "failed" : ["APPROVED", "MERGED"].includes(task.status) ? "succeeded" : ["IN_PROGRESS", "VERIFYING", "REVIEWING"].includes(task.status) ? "running" : "pending"),
    timing: data?.timing || {},
    elapsedSec: runInfo?.elapsed_sec,
    nodes,
    items,
    error: cache?.error || data?.error || "",
    connection: data?.connection || (cache?.error ? "unavailable" : "online"),
  };
}

function renderStepBuild(state, liveProgress) {
  const tasks = state.tasks || [];
  const ms = liveProgress?.milestone_summary || null;
  const totalTasks = ms ? ms.tasks_total : tasks.length;
  const doneTasks = ms ? ms.tasks_done : tasks.filter((t) => ["APPROVED", "MERGED"].includes(t.status)).length;
  const activeCount = ms ? ms.tasks_active : tasks.filter((t) => ["IN_PROGRESS", "VERIFYING", "REVIEWING"].includes(t.status)).length;
  const fusedCount = ms ? ms.tasks_fused : tasks.filter((t) => t.status === "FUSED").length;
  const pct = totalTasks > 0 ? Math.round((doneTasks * 100) / totalTasks) : 0;
  const schedOn = Boolean(liveProgress ? liveProgress.scheduler_running : state.scheduler_running);
  const autoResumable = Boolean(
    liveProgress?.auto_resumable || (!schedOn && ["APPROVED", "RUNNING", "STALLED"].includes(state.status) && totalTasks > doneTasks)
  );
  const runByTask = new Map((liveProgress?.active_runs || []).map((r) => [r.task_id, r]));

  const focused = resolveFocusedTask(tasks);
  if (focused) {
    const cache = dd.streamCache.get(focused.task_id);
    if (!cache) {
      queueMicrotask(() => fetchTaskStream(focused.task_id));
    }
  }

  let focusHtml = "";
  let focusHeaderTools = "";
  let focusMetaChecks = "";
  if (!focused) {
    focusHtml = `<div class="v5-empty-well">尚无已发布的研发工作包。完成方案确认后，工作包将在此进入开发与验证。<div class="v5-action-row"><button type="button" class="btn btn-primary" data-v5-goto="plan">前往第 3 步确认方案</button></div></div>`;
    focusMetaChecks = renderCheckItem("调度状态", "等待工作包", "idle");
  } else {
    const runInfo = runByTask.get(focused.task_id);
    const cache = dd.streamCache.get(focused.task_id);
    const canRetry = Boolean(runInfo?.stalled || focused.status === "FUSED" || runInfo?.run_status === "failed" || runInfo?.run_status === "cancelled");
    const taskStateBadge =
      focused.status === "FUSED" || runInfo?.stalled
        ? DISPLAY_STATES.EXECUTION_FAILED
        : ["APPROVED", "MERGED"].includes(focused.status)
          ? DISPLAY_STATES.DONE
          : focused.status === "AWAITING_HUMAN_REVIEW"
            ? DISPLAY_STATES.WAITING_DECISION
            : ["IN_PROGRESS", "VERIFYING", "REVIEWING"].includes(focused.status)
              ? DISPLAY_STATES.RUNNING
              : { key: "WAITING_DECISION", label: TASK_STATUS_CN[focused.status] || focused.status, tone: "waiting" };

    focusHeaderTools = `<div class="v5-focus-actions">
      ${canRetry ? `<button type="button" class="btn btn-primary btn-sm" data-vdd-restart="${esc(focused.task_id)}">重试此任务</button>` : ""}
      <button type="button" class="btn btn-sm" data-vdd-refresh-stream="${esc(focused.task_id)}">刷新流</button>
      <button type="button" class="btn btn-sm" data-vdd-drawer="${esc(focused.task_id)}" data-vdd-tab="diff">代码 Diff</button>
      <button type="button" class="btn btn-sm" data-vdd-drawer="${esc(focused.task_id)}" data-vdd-tab="verify">质量门禁</button>
    </div>`;

    const streamModel = buildTaskStreamModel(focused, runInfo, cache);
    const streamHtml = renderExecutionStreamHtml(streamModel, {
      detailsId: `v5-task-details-${focused.task_id}`,
      expanded: dd.taskStreamExpanded.has(focused.task_id),
      hideStageHeader: true,
      emptyText: cache?.loading ? "正在连接实时执行流…" : "该任务尚未开始执行，派发后将实时展示三层执行流。",
    });

    const stallAlert = runInfo?.stalled
      ? `<div class="v5-alert tone-exhausted"><strong>异常提醒：</strong>${esc(runInfo.stalled_reason || "当前任务长时间无进展")}</div>`
      : focused.failure_reason
        ? `<div class="v5-alert tone-failed"><strong>失败原因：</strong>${esc(focused.failure_reason)}</div>`
        : "";

    focusHtml = `
      <div class="v5-progress-bar-wrap">
        <div class="v5-progress-track"><div class="v5-progress-fill" style="width:${pct}%"></div></div>
        <span class="v5-progress-meta">已完成 ${doneTasks}/${totalTasks} · 执行中 ${activeCount}${fusedCount ? ` · 异常 ${fusedCount}` : ""}</span>
      </div>
      <div class="v5-focus-head">
        <div class="v5-focus-id">
          <span class="vmc-task-code">${esc(focused.task_id)}</span>
          <h3>${esc(focused.title)}</h3>
          ${renderDisplayStateBadge(taskStateBadge)}
        </div>
      </div>
      ${stallAlert}
      <div id="v5-focus-stream-host">${streamHtml}</div>
    `;

    const pathChips = (focused.allowed_paths || []).length
      ? `<div class="v5-path-list">${focused.allowed_paths.map((p) => `<code class="v5-path-chip">${esc(p)}</code>`).join("")}</div>`
      : `<span class="muted">未限定</span>`;
    const cmds = (focused.verify_cmds || []).join(" && ") || "默认验收";
    const criteria = (focused.acceptance_criteria || []).slice(0, 4);
    focusMetaChecks = `
      <div class="v5-check-list">
        ${renderCheckItem("调度器", schedOn ? "自动追踪中" : autoResumable ? "已暂停" : state.status === "COMPLETED" ? "全部完成" : "待命", schedOn ? "running" : autoResumable ? "waiting" : "done")}
        ${renderCheckItem("执行池", runInfo?.pool ? POOL_LABELS[runInfo.pool] || runInfo.pool : POOL_LABELS[state.settings?.execution_pool] || "自动", "idle")}
        ${renderCheckItem("耗时", fmtDurationSec(runInfo?.elapsed_sec) || "未上报", "idle")}
      </div>
      <div class="v5-well v5-task-spec-well">
        <div class="v5-spec-group"><span class="v5-well-label">允许范围</span>${pathChips}</div>
        <div class="v5-spec-group"><span class="v5-well-label">验证命令</span><code class="v5-cmd-block">${esc(cmds)}</code></div>
        ${criteria.length ? `<ul class="v5-bento-list">${criteria.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}
      </div>
      ${autoResumable ? `<div class="v5-action-row"><button type="button" class="btn btn-primary btn-sm" data-vdd-resume="1">恢复自动调度</button></div>` : ""}
    `;
  }

  const queueHtml = tasks.length
    ? `<div class="v5-queue-list">${tasks
        .map((t) => {
          const runInfo = runByTask.get(t.task_id);
          const selected = focused && focused.task_id === t.task_id;
          const tone =
            t.status === "FUSED" || runInfo?.stalled
              ? "failed"
              : ["APPROVED", "MERGED"].includes(t.status)
                ? "done"
                : ["IN_PROGRESS", "VERIFYING", "REVIEWING"].includes(t.status)
                  ? "running"
                  : t.status === "AWAITING_HUMAN_REVIEW"
                    ? "waiting"
                    : "idle";
          return `<button type="button" class="v5-queue-item ${selected ? "is-selected" : ""}" data-v5-focus-task="${esc(t.task_id)}">
            <span class="v5-check-dot tone-${tone}"></span>
            <span class="v5-queue-code">${esc(t.task_id)}</span>
            <span class="v5-queue-title">${esc(t.title)}</span>
            <span class="v5-queue-st tone-${tone}">${esc(TASK_STATUS_CN[t.status] || t.status)}</span>
          </button>`;
        })
        .join("")}</div>`
    : `<div class="v5-empty-inline">暂无工作包队列</div>`;

  return `<div class="v5-grid">
    <section class="v5-hero-card">
      <header class="v5-hero-head">
        <div class="v5-hero-title-wrap">
          <span class="v5-hero-step">04</span>
          <h2>开发与验证</h2>
        </div>
        ${focusHeaderTools}
      </header>
      ${focusHtml}
    </section>
    <aside class="v5-side-stack">
      <section class="v5-side-card">
        <div class="v5-side-head"><h3>工作包队列（${tasks.length}）</h3></div>
        ${queueHtml}
      </section>
      <section class="v5-side-card">
        <div class="v5-side-head"><h3>本步交付物与检查点</h3></div>
        ${focusMetaChecks}
      </section>
    </aside>
  </div>`;
}

function renderStepDeliver(state) {
  const milestones = state.milestones || [];
  const tasks = state.tasks || [];
  const reviewTasks = tasks.filter((t) => t.status === "AWAITING_HUMAN_REVIEW");
  const doneCount = tasks.filter((t) => ["APPROVED", "MERGED"].includes(t.status)).length;
  const mergedCount = milestones.filter((m) => m.status === "MERGED").length;

  const reviewHtml = reviewTasks.length
    ? `<div class="v5-section">
        <div class="v5-section-title">待人工审查（${reviewTasks.length}）</div>
        <div class="v5-bento-grid">${reviewTasks
          .map(
            (t) => `<article class="v5-bento-card">
              <div class="v5-bento-head"><span class="vmc-task-code">${esc(t.task_id)}</span><span class="tag warn">待审查</span></div>
              <h4 class="v5-bento-title">${esc(t.title)}</h4>
              <div class="v5-action-row">
                <button type="button" class="btn btn-primary btn-sm" data-vdd-drawer="${esc(t.task_id)}" data-vdd-tab="diff">查看代码 Diff</button>
                <button type="button" class="btn btn-sm" data-vdd-jump-view="inbox">进入行级审查</button>
              </div>
            </article>`
          )
          .join("")}</div>
      </div>`
    : "";

  const msHtml = milestones.length
    ? `<div class="v5-section">
        <div class="v5-section-title">里程碑验收与成品交付</div>
        <div class="v5-bento-grid">${milestones
          .map((m) => {
            const mTasks = tasks.filter((t) => t.milestone_id === m.milestone_id);
            const mDone = mTasks.filter((t) => ["APPROVED", "MERGED"].includes(t.status)).length;
            const ciTag = m.ci_status ? `<span class="tag ${m.ci_status === "SUCCESS" ? "ok" : m.ci_status === "FAILURE" ? "warn" : ""}">CI ${esc(m.ci_status)}</span>` : "";
            return `<article class="v5-bento-card">
              <div class="v5-bento-head">
                <span class="v5-bento-idx">${esc(m.milestone_id)}</span>
                <div class="btn-group">${ciTag}<span class="status-pill ${esc(m.status)}">${esc(MILESTONE_STATUS_CN[m.status] || m.status)}</span></div>
              </div>
              <h4 class="v5-bento-title">${esc(m.title)}</h4>
              <p class="muted">${esc(m.goal || "")}</p>
              <div class="v5-bento-meta">
                <div class="v5-bento-meta-row"><span>任务通过</span><strong>${mDone}/${mTasks.length}</strong></div>
                ${m.delivery_branch ? `<div class="v5-bento-meta-row"><span>交付分支</span><code>${esc(m.delivery_branch)}</code></div>` : ""}
              </div>
              <div class="v5-action-row">
                ${m.status === "AWAITING_MERGE" ? `<button type="button" class="btn btn-primary btn-sm" data-v5-merge="${esc(m.milestone_id)}">确认验收并交付</button>` : ""}
                ${m.status === "MERGED" && state.settings?.collaboration_mode === "files" ? `<a class="btn btn-primary btn-sm" download href="/vernal-api/milestones/${encodeURIComponent(m.milestone_id)}/files.zip${projectQuerySuffix("?")}">下载成品包 (ZIP)</a>` : ""}
                ${m.status === "MERGED" && m.preview_entry ? `<a class="btn btn-sm" target="_blank" rel="noopener" href="/vernal-api/preview/${encodeURIComponent(state.project_key)}/${encodeURIComponent(m.milestone_id)}/${m.preview_entry.split("/").map(encodeURIComponent).join("/")}">沙箱预览</a>` : ""}
                <button type="button" class="btn btn-sm" data-vdd-jump-view="inbox">完整审查与交付台</button>
              </div>
            </article>`;
          })
          .join("")}</div>
      </div>`
    : `<div class="v5-empty-well">尚无进入验收阶段的里程碑。开发与验证全部通过后，交付成品将汇总于此。</div>`;

  const sideChecks = [
    renderCheckItem("工作包通过", `${doneCount}/${tasks.length}`, tasks.length && doneCount === tasks.length ? "done" : "idle"),
    renderCheckItem("人工代码审查", reviewTasks.length ? `${reviewTasks.length} 项待审` : "无待审项", reviewTasks.length ? "waiting" : "done"),
    renderCheckItem("里程碑交付", `${mergedCount}/${milestones.length} 已合入`, milestones.length && mergedCount === milestones.length ? "done" : "idle"),
  ].join("");

  return `<div class="v5-grid">
    <section class="v5-hero-card">
      <header class="v5-hero-head">
        <div class="v5-hero-title-wrap">
          <span class="v5-hero-step">05</span>
          <h2>验收交付</h2>
          ${state.status === "COMPLETED" ? renderDisplayStateBadge(DISPLAY_STATES.DONE) : ""}
        </div>
      </header>
      ${reviewHtml}
      ${msHtml}
    </section>
    <aside class="v5-side-stack">
      <section class="v5-side-card">
        <div class="v5-side-head"><h3>交付检查点</h3></div>
        <div class="v5-check-list">${sideChecks}</div>
      </section>
      <section class="v5-side-card">
        <div class="v5-side-head"><h3>完整评审工作台</h3></div>
        <p class="vset-caption">需要逐行 Diff 评论、CI 日志明细或历史交付归档时，可打开审查与交付页。</p>
        <div class="v5-action-row"><button type="button" class="btn btn-sm" data-vdd-jump-view="inbox">打开审查与交付页 →</button></div>
      </section>
    </aside>
  </div>`;
}

function renderCurrent() {
  if (dd.lastState) renderStageDrilldown(dd.lastState, dd.lastLive, dd.opts);
}

export function renderStageDrilldown(state, liveProgress, opts = {}) {
  dd.lastState = state;
  dd.lastLive = liveProgress;
  dd.opts = { ...dd.opts, ...opts };

  const pid = getActiveProjectId();
  if (pid !== dd.projectId) {
    resetDrilldownProject();
    dd.lastState = state;
    dd.lastLive = liveProgress;
    dd.opts = opts;
  }

  const card = $("stage-drilldown-card");
  if (!card) return;
  if (!state || state.workspace_initialized === false) {
    card.hidden = true;
    const stepper = $("pipeline-stepper");
    if (stepper) stepper.hidden = true;
    return;
  }
  card.hidden = false;

  ensureSpecData();
  const mission = currentMission();
  const featObj = currentFeatureRecord(mission);

  if (!dd.selectedStepId || !dd.userPinnedStep) {
    dd.selectedStepId = resolveDefaultStep(state, dd.processData, mission);
  }

  renderFiveStepSpine($("pipeline-stepper"), {
    processData: dd.processData,
    state,
    mission,
    selectedStepId: dd.selectedStepId,
    onSelect: (stepId) => selectStage(stepId, { userInitiated: true }),
  });

  // 避免后台轮询在用户正在输入目标/补充说明/核验依据时重建 DOM 抢夺焦点
  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  if (
    activeEl &&
    card.contains?.(activeEl) &&
    ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl.tagName)
  ) {
    return;
  }

  if (dd.selectedStepId === "define") {
    card.innerHTML = renderStepDefine(state, mission, featObj);
  } else if (dd.selectedStepId === "spec") {
    card.innerHTML = renderStepSpec(state, mission, featObj);
  } else if (dd.selectedStepId === "plan") {
    card.innerHTML = renderStepPlan(state, mission, featObj);
  } else if (dd.selectedStepId === "deliver") {
    card.innerHTML = renderStepDeliver(state);
  } else {
    card.innerHTML = renderStepBuild(state, liveProgress);
  }

  // Mount unified 3-layer execution stream on planning steps
  if (mission && ["define", "spec", "plan"].includes(dd.selectedStepId)) {
    mountMissionExecution(mission.feature_id, async () => {
      ensureSpecData({ force: true });
      await dd.opts.onRefresh?.();
    });
    pollMissionExecution();
  }

  bindInteractions(card, state, mission);
}

function bindInteractions(card, state, mission) {
  const runAction = (fn) => async (ev) => {
    const btn = ev.currentTarget;
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    try {
      await fn();
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  };

  // Step jump buttons
  card.querySelectorAll("[data-v5-goto]").forEach((btn) => {
    btn.addEventListener("click", () => selectStage(btn.dataset.v5Goto, { userInitiated: true }));
  });

  // Mission switcher & creation
  $("v5-mission-select")?.addEventListener("change", (ev) => {
    const val = ev.target.value;
    if (val === "__new__") {
      dd.creatingMission = true;
      dd.editingBrief = false;
    } else {
      dd.creatingMission = false;
      dd.editingBrief = false;
      dd.selectedFeatureId = val;
    }
    dd.answerDrafts.clear();
    renderCurrent();
  });

  $("v5-new-mission")?.addEventListener("click", () => {
    dd.creatingMission = true;
    dd.editingBrief = false;
    dd.goalDraft = "";
    renderCurrent();
  });

  $("v5-edit-brief")?.addEventListener("click", () => {
    dd.editingBrief = true;
    dd.goalDraft = mission?.brief || "";
    renderCurrent();
  });

  $("v5-goal-cancel")?.addEventListener("click", () => {
    dd.creatingMission = false;
    dd.editingBrief = false;
    renderCurrent();
  });

  $("v5-goal-input")?.addEventListener("input", (ev) => {
    dd.goalDraft = ev.target.value;
  });

  $("v5-goal-submit")?.addEventListener(
    "click",
    runAction(async () => {
      const brief = ($("v5-goal-input")?.value || "").trim();
      if (!brief) throw new Error("请先填写研发目标");
      const fid = dd.editingBrief && mission ? mission.feature_id : "feature-" + Date.now().toString(36);
      const expectedRev = dd.editingBrief && mission ? mission.revision : 0;
      const saved = await api("/vernal-api/missions", {
        method: "POST",
        body: JSON.stringify({ feature_id: fid, brief, intent: "feature", expected_revision: expectedRev }),
      });
      dd.selectedFeatureId = saved.feature_id;
      dd.creatingMission = false;
      dd.editingBrief = false;
      dd.goalDraft = "";
      const res = await api(`/vernal-api/missions/${encodeURIComponent(saved.feature_id)}/continue`, {
        method: "POST",
        body: JSON.stringify({ expected_revision: saved.revision }),
      });
      dd.preflightEvidence = res.preflight || null;
      dd.userPinnedStep = false;
      ensureSpecData({ force: true });
      await dd.opts.onRefresh?.();
    })
  );

  // Decision option cards & inputs
  bindOptionCardClicks(card, {
    onSelect: (qid, val) => {
      dd.answerDrafts.set(qid, { answer: val, supplement: $("v5-supplement-" + qid)?.value || "" });
    },
  });

  card.querySelectorAll("[data-question],[data-supplement]").forEach((el) => {
    el.addEventListener("input", () => {
      const qid = Number(el.dataset.question || el.dataset.supplement);
      dd.answerDrafts.set(qid, {
        answer: $("v5-answer-" + qid)?.value || "",
        supplement: $("v5-supplement-" + qid)?.value || "",
      });
    });
  });

  const submitAnswers = async (questions) => {
    if (!mission) return;
    const answers = questions.map((q) => {
      const answer = $("v5-answer-" + q.clarify_id)?.value || "";
      const supplement = $("v5-supplement-" + q.clarify_id)?.value || "";
      if (!answer.trim()) throw new Error("请先回答：" + q.question);
      if (codepointLength(answer) > 10000 || codepointLength(supplement) > 10000) {
        throw new Error("回答和补充说明各不能超过 10000 字");
      }
      return { clarify_id: q.clarify_id, answer, supplement };
    });
    const res = await api(`/vernal-api/missions/${encodeURIComponent(mission.feature_id)}/answers`, {
      method: "POST",
      body: JSON.stringify({ expected_rev_id: mission.spec_rev_id, answers }),
    });
    dd.preflightEvidence = res.preflight || null;
    dd.answerDrafts.clear();
    dd.userPinnedStep = false;
    toast(res.continuation_error ? "回答已保存，后续步骤待触发：" + res.continuation_error : "决策已保存并继续推进");
    ensureSpecData({ force: true });
    await dd.opts.onRefresh?.();
  };

  $("v5-submit-answers")?.addEventListener(
    "click",
    runAction(async () => {
      const blocking = (mission?.questions || []).filter((q) => q.status === "OPEN" && q.severity === "BLOCKING");
      await submitAnswers(blocking);
    })
  );

  card.querySelectorAll("[data-default-save]").forEach((btn) => {
    btn.addEventListener(
      "click",
      runAction(async () => {
        const qid = Number(btn.dataset.defaultSave);
        const target = (mission?.questions || []).filter((q) => q.clarify_id === qid);
        await submitAnswers(target);
      })
    );
  });

  // Prerequisites
  card.querySelectorAll("[data-v5-prereq]").forEach((inp) => {
    inp.addEventListener("input", () => dd.prereqDrafts.set(inp.dataset.v5Prereq, inp.value));
  });
  card.querySelectorAll("[data-v5-prereq-save]").forEach((btn) => {
    btn.addEventListener(
      "click",
      runAction(async () => {
        if (!mission) return;
        const key = btn.dataset.v5PrereqSave;
        const val = card.querySelector(`[data-v5-prereq="${key}"]`)?.value || "";
        await api(`/vernal-api/missions/${encodeURIComponent(mission.feature_id)}/prerequisites`, {
          method: "POST",
          body: JSON.stringify({ expected_revision: mission.revision, key, evidence: val }),
        });
        dd.prereqDrafts.delete(key);
        toast("前置条件核验已保存");
        ensureSpecData({ force: true });
        await dd.opts.onRefresh?.();
      })
    );
  });

  // Continue / retry_failed / recover / publish / convert profile
  const doContinue = async (retryFailed) => {
    if (!mission) return;
    const payload = retryFailed
      ? { expected_revision: mission.revision, retry_failed: true }
      : { expected_revision: mission.revision };
    const res = await api(`/vernal-api/missions/${encodeURIComponent(mission.feature_id)}/continue`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    dd.preflightEvidence = res.preflight || null;
    dd.userPinnedStep = false;
    ensureSpecData({ force: true });
    await dd.opts.onRefresh?.();
  };

  $("v5-continue")?.addEventListener("click", runAction(() => doContinue(false)));
  $("v5-retry-failed")?.addEventListener("click", runAction(() => doContinue(true)));

  $("v5-recover")?.addEventListener(
    "click",
    runAction(async () => {
      await api("/vernal-api/missions/recover", { method: "POST", body: "{}" });
      toast("已触发执行状态核对");
      ensureSpecData({ force: true });
      await dd.opts.onRefresh?.();
    })
  );

  $("v5-publish-packages")?.addEventListener(
    "click",
    runAction(async () => {
      if (!mission?.packages?.length) return;
      await api(`/vernal-api/specifications/${encodeURIComponent(mission.feature_id)}/publish`, {
        method: "POST",
        body: JSON.stringify({ expected_hashes: mission.packages.map((p) => p.compiled_task_hash) }),
      });
      toast("工作包已冻结入库");
      dd.userPinnedStep = false;
      ensureSpecData({ force: true });
      await dd.opts.onRefresh?.();
    })
  );

  $("v5-convert-profile")?.addEventListener(
    "click",
    runAction(async () => {
      const ca = mission?.config_alignment;
      if (!mission || !ca?.can_convert_to_recommended) return;
      await api(`/vernal-api/missions/${encodeURIComponent(mission.feature_id)}/convert-profile`, {
        method: "POST",
        body: JSON.stringify({
          expected_revision: mission.revision,
          target_preset: ca.recommended_preset,
          target_process: ca.recommended_process,
          reason: "负责人确认切换至推荐配置",
        }),
      });
      toast("已切换至推荐配置");
      ensureSpecData({ force: true });
      await dd.opts.onRefresh?.();
    })
  );

  // Inline gate decisions in Step 2
  const decideGate = async (btn, decision) => {
    const recId = Number(btn.dataset.v5GatePass || btn.dataset.v5GateWaive || btn.dataset.v5GateReject);
    const comment = $("v5-gate-comment")?.value?.trim() || "";
    if ((decision === "waive" || decision === "reject") && !comment) {
      throw new Error("请填写原因后再提交");
    }
    const res = await api(`/vernal-api/gates/${recId}/decide`, {
      method: "POST",
      body: JSON.stringify({
        decision,
        comment,
        expected_round: Number(btn.dataset.gateRound || 0),
        expected_sha: btn.dataset.gateSha || "",
        actor: actorName(),
      }),
    });
    toast(
      decision === "pass"
        ? (res.frozen_task_ids || []).length
          ? "规格已批准，单包交付已启动"
          : "规格已批准放行"
        : decision === "waive"
          ? "已记录豁免放行"
          : "已驳回并等待修订"
    );
    dd.userPinnedStep = false;
    ensureSpecData({ force: true });
    await dd.opts.onRefresh?.();
  };

  card.querySelectorAll("[data-v5-gate-pass]").forEach((b) => b.addEventListener("click", runAction(() => decideGate(b, "pass"))));
  card.querySelectorAll("[data-v5-gate-waive]").forEach((b) => b.addEventListener("click", runAction(() => decideGate(b, "waive"))));
  card.querySelectorAll("[data-v5-gate-reject]").forEach((b) => b.addEventListener("click", runAction(() => decideGate(b, "reject"))));

  // Step 3 legacy approve & start
  card.querySelector("[data-vdd-approve-start]")?.addEventListener(
    "click",
    runAction(async () => {
      await api("/vernal-api/plan/approve", { method: "POST", body: JSON.stringify({ actor: actorName() }) });
      await api("/vernal-api/scheduler/start", { method: "POST" });
      toast("方案已批准，研发已启动");
      dd.userPinnedStep = false;
      await dd.opts.onRefresh?.();
    })
  );

  // Step 4 Focus + Queue bindings
  card.querySelectorAll("[data-v5-focus-task]").forEach((btn) => {
    btn.addEventListener("click", () => {
      dd.focusedTaskId = btn.dataset.v5FocusTask;
      dd.userPickedTask = true;
      fetchTaskStream(dd.focusedTaskId, { force: true });
      renderCurrent();
    });
  });

  if (dd.focusedTaskId) {
    const det = $(`v5-task-details-${dd.focusedTaskId}`);
    det?.addEventListener("toggle", (ev) => {
      if (ev.target.open) dd.taskStreamExpanded.add(dd.focusedTaskId);
      else dd.taskStreamExpanded.delete(dd.focusedTaskId);
      renderCurrent();
    });
  }

  card.querySelectorAll("[data-vdd-refresh-stream]").forEach((btn) => {
    btn.addEventListener("click", () => fetchTaskStream(btn.dataset.vddRefreshStream, { force: true }));
  });

  card.querySelectorAll("[data-vdd-drawer]").forEach((btn) => {
    btn.addEventListener("click", () => dd.opts.onOpenTask?.(btn.dataset.vddDrawer, btn.dataset.vddTab || "diff"));
  });

  card.querySelectorAll("[data-vdd-jump-view]").forEach((btn) => {
    btn.addEventListener("click", () => dd.opts.onSwitchView?.(btn.dataset.vddJumpView));
  });

  card.querySelector("[data-vdd-resume]")?.addEventListener(
    "click",
    runAction(async () => {
      await api("/vernal-api/scheduler/start", { method: "POST" });
      toast("研发调度已启动");
      await dd.opts.onRefresh?.();
    })
  );

  card.querySelectorAll("[data-vdd-restart]").forEach((btn) => {
    btn.addEventListener(
      "click",
      runAction(async () => {
        const tid = btn.dataset.vddRestart;
        if (!window.confirm(`确认重置并重新派发任务 ${tid} 吗？`)) return;
        await api(`/vernal-api/tasks/${encodeURIComponent(tid)}/restart`, { method: "POST" });
        dd.streamCache.delete(tid);
        toast(`已重置任务 ${tid}`);
        await dd.opts.onRefresh?.();
      })
    );
  });

  // Step 5 inline milestone merge
  card.querySelectorAll("[data-v5-merge]").forEach((btn) => {
    btn.addEventListener(
      "click",
      runAction(async () => {
        const mid = btn.dataset.v5Merge;
        if (!window.confirm(`确认通过里程碑 ${mid} 验收并交付？`)) return;
        const res = await api(`/vernal-api/milestones/${encodeURIComponent(mid)}/merge`, {
          method: "POST",
          body: JSON.stringify({ actor: actorName() }),
        });
        toast(res.delivery_branch ? `已交付至分支 ${res.delivery_branch}` : `里程碑 ${mid} 已完成交付`);
        await dd.opts.onRefresh?.();
      })
    );
  });
}
