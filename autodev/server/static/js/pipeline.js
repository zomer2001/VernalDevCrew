import { $, actorName, api, esc, toast } from "./api.js";
import { selectStage, setProcessData } from "./stage-drilldown.js";

const BLOCKER_GUIDANCE = {
  TARGET_CHANGED: { text: "文档已有新版本，请审阅当前版本", actionLabel: "查看当前文档", actionView: "council" },
  TARGET_MISSING: { text: "审批目标文档尚未归档，请先生成或归档文档", actionLabel: "打开文档中心", actionView: "council" },
  FILE_MISSING_OR_DRIFTED: { text: "受影响文档缺失或存在未归档外部改动，请先修订或恢复", actionLabel: "进入文档修订/恢复", actionView: "council" },
  OPEN_QUESTIONS: { text: "还有影响交付的关键问题未回答", actionLabel: "前往回答问题", actionView: "council" },
  ASSESSMENT_PENDING: { text: "回答已保存，请重新评估整理规格后再审批", actionLabel: "前往需求面板", actionView: "council" },
  ASSESSMENT_RUNNING: { text: "回答已保存，正在重新整理规格", actionLabel: "", actionView: "" },
  CHECKLIST_RUNNING: { text: "规格质量检查正在进行，完成后可审阅批准", actionLabel: "", actionView: "" },
  MISSION_RUNNING: { text: "当前需求流程正在运行，完成后可审阅批准", actionLabel: "", actionView: "" },
  CHECKLIST_MISSING: { text: "当前版本尚未完成规格质量检查", actionLabel: "继续质量检查", actionView: "council" },
  CHECKLIST_STALE: { text: "质量检查基于旧版本规格，请重新检查", actionLabel: "重新执行检查", actionView: "council" },
  CHECKLIST_FINDINGS_MISSING: { text: "质量检查缺少结构化发现记录，请重新检查", actionLabel: "重新执行检查", actionView: "council" },
  CHECKLIST_CRITICAL_FINDINGS: { text: "规格质量检查存在严重问题，请先修订规格", actionLabel: "查看发现并修订", actionView: "council" },
  PREREQUISITES_UNVERIFIED: { text: "交付前置条件尚未提供核验依据", actionLabel: "补充核验依据", actionView: "council" },
  CONSTITUTION_MISSING: { text: "尚未建立项目宪章", actionLabel: "前往需求面板", actionView: "council" },
  LITE_BUNDLE_STALE: { text: "轻量规划组合已变更，请重新生成后再审批", actionLabel: "前往需求面板", actionView: "council" },
  PERMISSION_DENIED: { text: "材料已齐全，但当前账号缺少审批角色权限", actionLabel: "", actionView: "" },
};

export const FIVE_STEPS = [
  { id: "define", num: "01", name: "明确需求" },
  { id: "spec", num: "02", name: "审定规格" },
  { id: "plan", num: "03", name: "确认方案" },
  { id: "build", num: "04", name: "开发与验证" },
  { id: "deliver", num: "05", name: "验收交付" },
];

const STEP_STATUS_META = {
  DONE: { label: "已完成", cls: "is-done" },
  ACTIVE: { label: "进行中", cls: "is-active" },
  WAITING: { label: "待确认", cls: "is-waiting" },
  FAILED: { label: "需处理", cls: "is-failed" },
  PENDING: { label: "未开始", cls: "is-pending" },
};

export function describeGateState(rec) {
  const blockers = Array.isArray(rec.blockers) ? rec.blockers : [];
  const primary = blockers[0] || null;
  const contentCurrent = rec.content_current !== undefined ? Boolean(rec.content_current) : rec.status !== "STALE";
  const readyForDecision = rec.ready_for_decision !== undefined ? Boolean(rec.ready_for_decision) : rec.status === "PENDING";
  const canApprove = rec.can_approve !== undefined ? Boolean(rec.can_approve) : rec.status === "PENDING" && contentCurrent && readyForDecision;
  const canWaive = rec.can_waive !== undefined ? Boolean(rec.can_waive) : canApprove;
  if (primary) {
    const guide = BLOCKER_GUIDANCE[primary.code] || { text: primary.message || "尚不满足审批条件", actionLabel: "", actionView: "" };
    const featureNote = primary.feature_id ? ` [${primary.feature_id}]` : "";
    return {
      contentCurrent,
      readyForDecision,
      canApprove,
      canWaive,
      code: primary.code || "",
      detail: `${primary.message || guide.text}${featureNote && !(primary.message || "").includes(primary.feature_id) ? featureNote : ""}`,
      actionLabel: guide.actionLabel,
      actionView: guide.actionView,
    };
  }
  if (!contentCurrent || rec.status === "STALE") {
    return {
      contentCurrent: false,
      readyForDecision: false,
      canApprove: false,
      canWaive: false,
      code: "TARGET_CHANGED",
      detail: rec.stale_reason || "文档已有新版本，请审阅当前版本",
      actionLabel: "进入文档修订/恢复",
      actionView: "council",
    };
  }
  return {
    contentCurrent: true,
    readyForDecision: true,
    canApprove,
    canWaive,
    code: "READY",
    detail: "当前版本已满足审批前置条件，可审阅批准",
    actionLabel: "",
    actionView: "",
  };
}

export function renderPendingGateBanner(pendingGate) {
  const rec = pendingGate.rec;
  const info = describeGateState(rec);
  const tagText = !info.contentCurrent ? "版本已变更" : info.canApprove ? "待审阅批准" : "等待前置条件";
  const actionBtn =
    info.actionLabel && info.actionView
      ? `<button type="button" class="btn btn-sm" data-gate-nav="${esc(info.actionView)}">${esc(info.actionLabel)}</button>`
      : "";
  return `<div class="v5-gate-bar" data-gate-blocker-code="${esc(info.code)}">
    <div class="v5-gate-info">
      <span class="tag ${info.canApprove ? "warn" : ""}">${esc(tagText)}</span>
      <strong>${esc(pendingGate.gate.name)}</strong>
      <span class="muted">v${rec.target_version || 0} · ${esc(info.detail)}</span>
    </div>
    <div class="v5-gate-actions">
      ${actionBtn}
      <button type="button" class="btn btn-primary btn-sm" ${info.canApprove ? "" : "disabled"} data-gate-decide="pass" data-gate-rec="${rec.record_id}" data-gate-round="${rec.round}" data-gate-sha="${esc(rec.target_sha || "")}">批准放行</button>
      <details class="v5-waive-disclosure">
        <summary class="btn btn-sm">豁免</summary>
        <div class="v5-waive-pop">
          <input id="quick-gate-comment" type="text" placeholder="填写豁免原因…" />
          <button type="button" class="btn btn-sm" ${info.canWaive ? "" : "disabled"} data-gate-decide="waive" data-gate-rec="${rec.record_id}" data-gate-round="${rec.round}" data-gate-sha="${esc(rec.target_sha || "")}">确认豁免</button>
        </div>
      </details>
    </div>
  </div>`;
}

export function computeFiveStepStatuses(processData, state, mission) {
  const byId = new Map((processData?.stages || []).map((s) => [s.id, s]));
  const tasks = state?.tasks || [];
  const milestones = state?.milestones || [];
  const mState = mission?.state || "";
  const dState = mission?.display_state || "";

  const reqStage = byId.get("requirements");
  const archStage = byId.get("architecture");
  const ddStage = byId.get("detailed_design");
  const implStage = byId.get("implementation");
  const testStage = byId.get("testing");
  const revStage = byId.get("code_review");
  const delivStage = byId.get("integration_delivery");

  const hasTasks = tasks.length > 0;
  const allTasksDone = hasTasks && tasks.every((t) => ["APPROVED", "MERGED", "CANCELLED"].includes(t.status));
  const anyTaskActive = tasks.some((t) => ["IN_PROGRESS", "VERIFYING", "REVIEWING"].includes(t.status));
  const anyTaskFused = tasks.some((t) => t.status === "FUSED");
  const anyHumanReview = tasks.some((t) => t.status === "AWAITING_HUMAN_REVIEW");
  const anyAwaitingMerge = milestones.some((m) => m.status === "AWAITING_MERGE");
  const allMerged = milestones.length > 0 && milestones.every((m) => m.status === "MERGED");

  // 01 明确需求
  let define = "PENDING";
  if (hasTasks || ["NEEDS_CHECKLIST", "CHECKLIST_BLOCKED", "WAITING_APPROVAL", "NEEDS_PLAN", "READY_TO_PUBLISH", "PUBLISHED"].includes(mState)) {
    define = "DONE";
  } else if (mState === "RUNNING" || dState === "RUNNING" || dState === "REWORKING") {
    define = "ACTIVE";
  } else if (["WAITING_ANSWERS", "WAITING_PREREQUISITES"].includes(mState)) {
    define = "WAITING";
  } else if (["REWORK_STOPPED", "REVIEW_BLOCKED"].includes(mState) || ["REWORK_EXHAUSTED", "EXECUTION_FAILED"].includes(dState)) {
    define = "FAILED";
  } else if (mission || (state?.slices ?? state?.slices_count ?? 0) > 0) {
    define = reqStage?.status === "PASSED" ? "DONE" : "WAITING";
  } else if (reqStage?.status === "PASSED") {
    define = "DONE";
  } else {
    define = "WAITING";
  }

  // 02 审定规格
  let spec = "PENDING";
  if (hasTasks || ["NEEDS_PLAN", "READY_TO_PUBLISH", "PUBLISHED"].includes(mState) || reqStage?.status === "PASSED") {
    spec = "DONE";
  } else if (mState === "WAITING_APPROVAL" || reqStage?.status === "WAITING_GATE") {
    spec = "WAITING";
  } else if (mState === "CHECKLIST_BLOCKED" || (mState === "REVIEW_BLOCKED" && define === "DONE")) {
    spec = "FAILED";
  } else if (mState === "NEEDS_CHECKLIST" || (mState === "RUNNING" && mission?.spec_rev_no > 0)) {
    spec = "ACTIVE";
  }

  // 03 确认方案
  let plan = "PENDING";
  if (hasTasks && (state?.status === "RUNNING" || state?.status === "COMPLETED" || state?.status === "STALLED" || anyTaskActive || allTasksDone)) {
    plan = "DONE";
  } else if (mState === "PUBLISHED" && hasTasks) {
    plan = state?.status === "PLANNED" ? "WAITING" : "DONE";
  } else if (mState === "READY_TO_PUBLISH" || state?.status === "PLANNED" || archStage?.status === "WAITING_GATE" || ddStage?.status === "WAITING_GATE") {
    plan = "WAITING";
  } else if (mState === "NEEDS_PLAN" || state?.planning || archStage?.status === "IN_PROGRESS" || ddStage?.status === "IN_PROGRESS") {
    plan = "ACTIVE";
  } else if (state?.status === "APPROVED" && hasTasks) {
    plan = "WAITING";
  } else if (archStage?.status === "PASSED" && (!ddStage || ddStage.status === "PASSED" || ddStage.status === "SKIPPED")) {
    plan = "DONE";
  }

  // 04 开发与验证
  let build = "PENDING";
  if (allTasksDone || state?.status === "COMPLETED" || (implStage?.status === "PASSED" && (!testStage || testStage.status === "PASSED" || testStage.status === "SKIPPED"))) {
    build = "DONE";
  } else if (anyTaskFused || state?.status === "STALLED" || implStage?.status === "FAILED" || testStage?.status === "FAILED") {
    build = "FAILED";
  } else if (anyTaskActive || state?.scheduler_running || implStage?.status === "IN_PROGRESS" || testStage?.status === "IN_PROGRESS") {
    build = "ACTIVE";
  } else if (hasTasks && plan === "DONE") {
    build = "ACTIVE";
  }

  // 05 验收交付：仅在存在待人工审查/待合入里程碑、全部开发任务完成或交付阶段实际运行时激活
  let deliver = "PENDING";
  if (state?.status === "COMPLETED" || allMerged || delivStage?.status === "PASSED") {
    deliver = "DONE";
  } else if (anyHumanReview || anyAwaitingMerge || delivStage?.status === "WAITING_GATE") {
    deliver = "WAITING";
  } else if (revStage?.status === "FAILED" || delivStage?.status === "FAILED") {
    deliver = "FAILED";
  } else if (allTasksDone || delivStage?.status === "IN_PROGRESS") {
    deliver = "ACTIVE";
  }

  return { define, spec, plan, build, deliver };
}

export function renderFiveStepSpine(el, { processData, state, mission, selectedStepId, onSelect }) {
  if (!el) return;
  if (!state || state.workspace_initialized === false) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const gbar = $("goal-bar");
  if (gbar) {
    gbar.dataset.replacedByStepper = "1";
    gbar.hidden = true;
  }

  const statuses = computeFiveStepStatuses(processData, state, mission);
  const stepsHtml = FIVE_STEPS.map((step) => {
    const stKey = statuses[step.id] || "PENDING";
    const meta = STEP_STATUS_META[stKey] || STEP_STATUS_META.PENDING;
    const selected = selectedStepId === step.id;
    return `<button type="button" class="v5-step ${meta.cls} ${selected ? "is-selected" : ""}" data-pstep-id="${esc(step.id)}" aria-pressed="${selected ? "true" : "false"}">
      <span class="v5-step-top">
        <span class="v5-step-num">${step.num}</span>
        <span class="v5-step-pill ${meta.cls}">${esc(meta.label)}</span>
      </span>
      <span class="v5-step-name">${esc(step.name)}</span>
    </button>`;
  }).join("");

  el.innerHTML = `<nav class="v5-spine" aria-label="研发五步流程">${stepsHtml}</nav>`;

  el.querySelectorAll("[data-pstep-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      onSelect ? onSelect(btn.dataset.pstepId) : selectStage(btn.dataset.pstepId, { userInitiated: true });
    });
  });
}

async function loadAndRenderPipeline(state, switchView, refresh) {
  const el = $("pipeline-stepper");
  if (!el) return;
  try {
    const data = await api("/vernal-api/process");
    setProcessData(data);
  } catch {
    setProcessData(null);
  }
}

export function initPipelineModule({ registerViewHooks, refresh, switchView }) {
  registerViewHooks({
    onOverviewRender: (state) => {
      loadAndRenderPipeline(state, switchView, refresh);
    },
  });
}
