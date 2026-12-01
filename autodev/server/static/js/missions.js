import { $, api, esc, toast, getActiveProjectId, root } from "./api.js";
import {
  renderDisplayStateBadge,
  resolveDisplayState,
} from "./execution-stream.js";
import { mountMissionExecution } from "./mission-execution.js";

const STATE_LABELS = {
  NEEDS_ASSESSMENT: "待评估需求",
  WAITING_ANSWERS: "请确认关键决策",
  WAITING_PREREQUISITES: "先完成交付前置条件",
  NEEDS_CHECKLIST: "待检查规格质量",
  CHECKLIST_BLOCKED: "规格质量检查未通过，请先修订规格",
  WAITING_APPROVAL: "规格已就绪，等待审定批准",
  NEEDS_PLAN: "规格已批准，可生成实施方案",
  READY_TO_PUBLISH: "工作包已就绪，确认后进入开发",
  PUBLISHED: "工作包已冻结，进入研发交付",
  RUNNING: "正在处理需求",
  NEEDS_REWORK: "校验要求修正，可自动处理",
  REWORK_STOPPED: "自动修正已暂停",
  REVIEW_BLOCKED: "执行或检查受阻",
};

let project = "";
let selected = "";
let draft = "";
let generation = 0;
let evidence = null;
const drafts = new Map();
const evidenceDrafts = new Map();
let lastDiff = null;

export function codepointLength(text) {
  return Array.from(String(text ?? "")).length;
}

export function renderQualityReviewHtml(qr, { id = "mission-quality-review" } = {}) {
  if (!qr || (qr.status === "MISSING" && !(qr.history || []).length)) return "";
  const c = qr.counts || { CRITICAL: 0, WARNING: 0, INFO: 0, total: 0 };
  const tag =
    qr.status === "STALE" ? "（已过期）" : qr.status === "MISSING_METADATA" ? "（缺少发现记录）" : "";
  const summary = `质量检查结果${qr.checklist_rev_no ? ` · 第 ${qr.checklist_rev_no} 版` : ""}${tag} · 严重 ${c.CRITICAL || 0} / 提醒 ${c.WARNING || 0} / 信息 ${c.INFO || 0}`;
  const renderFinding = (f) =>
    `<li><strong>[${esc(f.severity)}] ${esc(f.id || "")}</strong>${f.category ? ` (${esc(f.category)})` : ""}：${esc(f.message)}${f.target ? ` <span class="muted">位置：${esc(f.target)}</span>` : ""}</li>`;
  const currentList = (qr.findings || []).length
    ? `<ul>${qr.findings.map(renderFinding).join("")}</ul>`
    : `<p class="muted">${qr.metadata_present ? "当前版本无未结质量发现。" : "缺少结构化发现记录，不能视为无问题。"}</p>`;
  const hist = (qr.history || []).length
    ? `<details class="quality-history"><summary>历史检查记录（${qr.history.length} 版）</summary>${qr.history
        .map(
          (h) =>
            `<div><p class="muted">第 ${h.rev_no} 版 · 严重 ${h.counts?.CRITICAL || 0} / 提醒 ${h.counts?.WARNING || 0} / 信息 ${h.counts?.INFO || 0}</p>${
              (h.findings || []).length ? `<ul>${h.findings.map(renderFinding).join("")}</ul>` : `<p class="muted">无记录</p>`
            }</div>`
        )
        .join("")}</details>`
    : "";
  return `<details id="${esc(id)}" class="v5-well-details"><summary>${esc(summary)}</summary><div class="v5-well-details-body">${
    qr.next_action ? `<p class="muted">${esc(qr.next_action)}</p>` : ""
  }<div class="quality-current"><strong>当前版本发现</strong>${currentList}</div>${hist}</div></details>`;
}

export function renderQuestionCardHtml(q, { currentAnswer = "", currentSupplement = "", idPrefix = "mission" } = {}) {
  const qid = q.clarify_id;
  const answerVal = currentAnswer ?? "";
  const suppVal = currentSupplement ?? "";
  const answerId = `${idPrefix}-answer-${qid}`;
  const suppId = `${idPrefix}-supplement-${qid}`;
  const hasOptions = Array.isArray(q.options) && q.options.length > 0;
  const optionsHtml = hasOptions
    ? `<input type="hidden" id="${esc(answerId)}" data-question="${qid}" value="${esc(answerVal)}" />
       <div class="vq-option-grid" role="radiogroup" aria-label="${esc(q.question)}">
         ${q.options
           .map((opt) => {
             const isSelected = opt === answerVal;
             const isDefault = opt === q.default_option;
             return `<button type="button" class="vq-option-card ${isSelected ? "is-selected" : ""}" data-option-for="${qid}" data-option-prefix="${esc(idPrefix)}" data-option-val="${esc(opt)}" role="radio" aria-checked="${isSelected ? "true" : "false"}">
               <span class="vq-option-check" aria-hidden="true"></span>
               <span class="vq-option-text">
                 <strong>${esc(opt)}</strong>
                 ${isDefault ? `<span class="vq-rec-chip">推荐</span>` : ""}
               </span>
             </button>`;
           })
           .join("")}
       </div>`
    : `<input class="vq-text-input" id="${esc(answerId)}" data-question="${qid}" value="${esc(answerVal)}" placeholder="输入你的决定…" />`;

  return `<div class="vq-card mission-question" data-clarify-id="${qid}">
    <div class="vq-card-head">
      <strong class="vq-title">${esc(q.question)}</strong>
      ${q.rationale ? `<p class="vq-rationale">${esc(q.rationale)}</p>` : ""}
    </div>
    ${optionsHtml}
    <details class="vq-supplement-toggle" ${suppVal ? "open" : ""}>
      <summary>+ 补充说明</summary>
      <textarea id="${esc(suppId)}" data-supplement="${qid}" rows="2" placeholder="可选补充边界条件或说明…">${esc(suppVal)}</textarea>
    </details>
    ${q.status === "AUTO_DEFAULTED" ? `<div class="vq-default-foot"><button type="button" class="btn btn-sm" data-default-save="${qid}">更新此默认值</button></div>` : ""}
  </div>`;
}

export function renderWorkPackageBentoHtml(packages = []) {
  if (!packages.length) return "";
  return `<div class="v5-bento-grid">${packages
    .map((pkg, idx) => {
      const task = pkg.task || pkg;
      const paths = (task.allowed_paths || []).slice(0, 4);
      const criteria = (task.acceptance_criteria || []).slice(0, 4);
      const cmds = (task.verify_cmds || []).slice(0, 2);
      return `<article class="v5-bento-card">
        <div class="v5-bento-head">
          <span class="v5-bento-idx">WP-${String(idx + 1).padStart(2, "0")}</span>
          ${task.module ? `<span class="tag">${esc(task.module)}</span>` : ""}
        </div>
        <h4 class="v5-bento-title">${esc(task.title || task.task_id || "工作包")}</h4>
        ${criteria.length ? `<ul class="v5-bento-list">${criteria.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}
        <div class="v5-bento-meta">
          ${paths.length ? `<div class="v5-bento-meta-row"><span>修改范围</span><code>${esc(paths.join("、"))}</code></div>` : ""}
          ${cmds.length ? `<div class="v5-bento-meta-row"><span>验证命令</span><code>${esc(cmds.join(" && "))}</code></div>` : ""}
        </div>
      </article>`;
    })
    .join("")}</div>`;
}

export function renderPreflightChecksHtml(value) {
  if (!value) return "";
  return `<div class="v5-well v5-preflight-box">
    <strong>${value.ready ? "执行环境检查通过" : "执行条件尚未满足，需求已保留"}</strong>
    <ul>${(value.checks || []).map((c) => `<li>${c.ok ? "已确认" : "待处理"}：${esc(c.message)}</li>`).join("")}</ul>
    ${value.verification ? `<p class="muted">${esc(value.verification)}</p>` : ""}
  </div>`;
}

export function bindOptionCardClicks(container, { onSelect } = {}) {
  container.querySelectorAll("[data-option-for]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const qid = Number(btn.dataset.optionFor);
      const prefix = btn.dataset.optionPrefix || "mission";
      const val = btn.dataset.optionVal || "";
      const input = $(`${prefix}-answer-${qid}`);
      if (input) input.value = val;
      container.querySelectorAll(`[data-option-for="${qid}"]`).forEach((other) => {
        const on = other === btn;
        other.classList.toggle("is-selected", on);
        other.setAttribute("aria-checked", on ? "true" : "false");
      });
      onSelect?.(qid, val);
    });
  });
}

export function renderMissions(data, refresh) {
  if (!Array.isArray(data.missions)) return;
  const pid = getActiveProjectId();
  const ticket = ++generation;
  if (pid !== project) {
    project = pid;
    selected = "";
    draft = "";
    evidence = null;
    drafts.clear();
    evidenceDrafts.clear();
    lastDiff = null;
  }
  const active = () => getActiveProjectId() === pid && generation === ticket;
  const docs = $("docs-center-mount");
  if (!docs) return;
  let mount = $("missions-mount");
  if (!mount) {
    mount = document.createElement("section");
    mount.id = "missions-mount";
    docs.before(mount);
  }
  let advanced = $("missions-advanced");
  if (!advanced) {
    advanced = document.createElement("details");
    advanced.id = "missions-advanced";
    advanced.innerHTML = "<summary>高级：功能规格源文件修订与单步工具</summary>";
    docs.before(advanced);
  }
  const old = $("specifications-mount");
  if (old) advanced.append(old);
  const council = $("view-council")?.querySelector(".council-layout");
  if (council) advanced.append(council);
  const legacyDebate = $("btn-run-council");
  if (legacyDebate) legacyDebate.hidden = Boolean(data.enabled || data.missions.length);
  const interject = $("btn-council-interject")?.closest(".interject-box");
  if (interject) interject.hidden = Boolean(data.enabled || data.missions.length);

  if (!selected && data.missions.length) selected = data.missions[0].feature_id;
  const mission = data.missions.find((m) => m.feature_id === selected);
  const feature = mission?.feature_id || "feature-" + Date.now().toString(36);
  const run = Boolean(data.running || mission?.state === "RUNNING");
  const display = resolveDisplayState(mission, run);
  const showAssessment = mission?.route && (mission.state_before_running || mission.state) !== "NEEDS_ASSESSMENT";
  const blocking = (mission?.questions || []).filter((q) => q.status === "OPEN" && q.severity === "BLOCKING");
  const defaults = (mission?.questions || []).filter((q) => q.status === "AUTO_DEFAULTED");
  const featObj = (data.features || []).find((f) => f.feature_id === feature);
  const source = featObj?.sources?.spec;
  const qr = mission?.quality_review || featObj?.quality_review || null;

  const canContinue =
    ["NEEDS_ASSESSMENT", "NEEDS_CHECKLIST", "NEEDS_PLAN", "NEEDS_REWORK"].includes(mission?.state) &&
    display.key !== "REWORK_EXHAUSTED" &&
    display.key !== "EXECUTION_FAILED";

  const renderField = (q) =>
    renderQuestionCardHtml(q, {
      currentAnswer: drafts.get(q.clarify_id)?.answer ?? q.answer ?? "",
      currentSupplement: drafts.get(q.clarify_id)?.supplement ?? "",
      idPrefix: "mission",
    });

  mount.className = "mission-panel";
  mount.innerHTML = `<header class="mission-head">
      <div class="mission-head-title">
        <h2>需求与规格交付</h2>
        ${mission ? renderDisplayStateBadge(display) : ""}
      </div>
      <div class="mission-toolbar">
        <select id="mission-select" aria-label="选择需求">
          <option value="new">新增需求</option>
          ${data.missions
            .map(
              (m) =>
                `<option value="${esc(m.feature_id)}" ${m.feature_id === selected ? "selected" : ""}>${esc(m.brief.slice(0, 42))}</option>`
            )
            .join("")}
        </select>
        <button id="mission-refresh" type="button" class="btn btn-sm">刷新</button>
      </div>
    </header>
    ${
      !mission
        ? `<div class="v5-composer">
            <label for="mission-brief" class="lf-label">这次要完成什么</label>
            <textarea id="mission-brief" class="v5-goal-textarea" rows="8" maxlength="50000" placeholder="说明目标、首版范围与验收方式…">${esc(draft)}</textarea>
            <div class="v5-action-row">
              <button type="button" class="btn btn-primary btn-lg" id="mission-save">保存并评估需求</button>
            </div>
          </div>`
        : `<div class="mission-status" role="status">${esc(STATE_LABELS[mission.state] || mission.state)}${mission.spec_rev_no ? ` · 规格第 ${mission.spec_rev_no} 版` : ""}</div>
          <div class="v5-well mission-brief-box">${esc(mission.brief)}</div>
          ${
            showAssessment
              ? `<div class="v5-meta-strip">
                  <span>${{ greenfield: "全新项目", existing_local: "已有本机代码", existing_git: "已有 Git 仓库" }[mission.route.source_origin] || ""}</span>
                  <span>${mission.route.clarity_level === "READY_LITE" ? "轻量双 Run 通道" : mission.route.clarity_level === "NEEDS_CLARIFICATION" ? "待确认边界" : "标准多包通道"}</span>
                  <span>风险 ${{ low: "低", medium: "中", high: "高" }[mission.assessment?.risk] || "中"}</span>
                </div>
                ${mission.assessment?.rationale ? `<p class="muted">${esc(mission.assessment.rationale)}</p>` : ""}
                ${mission.route.limitation ? `<p class="muted">${esc(mission.route.limitation)}</p>` : ""}`
              : ""
          }
          ${
            showAssessment && mission.config_alignment && !mission.config_alignment.aligned
              ? `<div class="mission-config-mismatch" id="mission-config-alignment"><p class="muted">${esc(
                  mission.config_alignment.mismatch_reason || "本次评估推荐配置与当前锁定配置不同。"
                )}</p>${
                  mission.config_alignment.can_convert_to_recommended
                    ? `<button type="button" class="btn btn-sm" id="mission-convert-profile" ${run ? "disabled" : ""}>切换至推荐配置（${esc(
                        mission.config_alignment.recommended_preset
                      )} / ${esc(mission.config_alignment.recommended_process)}）</button>`
                    : ""
                }</div>`
              : ""
          }
          ${
            mission.last_error || mission.blocker
              ? `<div class="v5-alert ${display.key === "REWORK_EXHAUSTED" ? "tone-exhausted" : "tone-failed"}" role="alert">
                  ${display.categoryLabel ? `<strong>${esc(display.categoryLabel)}：</strong>` : ""}
                  <span>${esc(mission.last_error || mission.blocker)}</span>
                </div>`
              : ""
          }
          ${blocking.map(renderField).join("")}
          ${blocking.length ? `<div class="v5-action-row"><button type="button" class="btn btn-primary" id="mission-answers" ${run ? "disabled" : ""}>确认回答并继续</button></div>` : ""}
          ${defaults.length ? `<details class="v5-well-details"><summary>已采用 ${defaults.length} 项低风险默认值，可修改</summary><div class="v5-well-details-body">${defaults.map(renderField).join("")}</div></details>` : ""}
          ${(mission.prerequisites || [])
            .map(
              (p) =>
                `<div class="v5-well mission-prereq"><strong>${esc(p.description)}</strong><p class="muted">${esc(p.evidence_needed)}</p><div class="inline-form"><input type="text" data-prerequisite="${esc(p.key)}" placeholder="写明实际检查结果或证据位置" /><button type="button" class="btn btn-sm" data-evidence-save="${esc(p.key)}">记录核验依据</button></div></div>`
            )
            .join("")}
          ${source ? `<details class="v5-well-details"><summary>审阅当前规格 · 第 ${source.rev_no} 版</summary><div class="v5-well-details-body"><pre class="mission-document">${esc(source.content_text)}</pre></div></details>` : ""}
          ${renderQualityReviewHtml(qr)}
          ${
            (mission.repair?.findings || []).length
              ? `<div class="v5-alert tone-exhausted"><strong>当前待处理问题</strong><p>已自动修正 ${Number(mission.repair.round || 0)} 轮</p><ul>${mission.repair.findings
                  .map(
                    (f) =>
                      `<li>${esc(f.message)}${
                        f.repair_target ? `（${esc({ plan: "方案修正", tasks: "任务修正", spec: "规格决策" }[f.repair_target] || f.repair_target)}）` : ""
                      }</li>`
                  )
                  .join("")}</ul></div>`
              : ""
          }
          ${canContinue ? `<div class="v5-action-row"><button type="button" class="btn btn-primary" id="mission-continue" ${run ? "disabled" : ""}>${mission.state === "NEEDS_REWORK" ? "修正并复审" : mission.last_error ? "从已保存步骤继续" : "继续需求交付"}</button></div>` : ""}
          ${display.canRetryFailed ? `<div class="v5-action-row"><button type="button" class="btn btn-primary" id="mission-retry-failed" ${run ? "disabled" : ""}>重试当前步骤</button></div>` : ""}
          ${mission.state === "WAITING_APPROVAL" ? `<div class="v5-action-row"><button type="button" class="btn" id="mission-home">前往工作台审批规格</button></div>` : ""}
          ${mission.state === "READY_TO_PUBLISH" ? `${renderWorkPackageBentoHtml(mission.packages || [])}<div class="v5-action-row"><button type="button" class="btn btn-primary" id="mission-publish">冻结并发布以上工作包</button></div>` : ""}
          ${mission.state === "PUBLISHED" ? `<div class="v5-action-row"><button type="button" class="btn" id="mission-home">返回研发工作台</button></div>` : ""}
          ${mission.state === "RUNNING" && !data.running ? `<div class="v5-action-row"><button type="button" class="btn" id="mission-recover">核对执行记录并恢复</button></div>` : ""}
          <section id="mission-execution" class="mission-stream-mount"></section>`
    }
    <div id="mission-checks" aria-live="polite"></div>
    <div id="mission-answer-revision" aria-live="polite"></div>`;

  if (mission) mountMissionExecution(feature, refresh);

  const showChecks = (value) => {
    if (!active() || !value) return;
    const host = $("mission-checks");
    if (host) host.innerHTML = renderPreflightChecksHtml(value);
  };
  if (evidence && !evidence.ready) showChecks(evidence);

  const showDiff = () => {
    if (lastDiff?.feature === feature) {
      const host = $("mission-answer-revision");
      if (host) {
        host.innerHTML = `<details class="v5-well-details" open><summary>回答已保存，以下为本次变更</summary><div class="v5-well-details-body"><pre class="mission-document">${esc(lastDiff.diff)}</pre></div></details>`;
      }
    }
  };
  showDiff();

  mount.querySelectorAll("[data-prerequisite]").forEach((el) => {
    el.value = evidenceDrafts.get(feature + ":" + el.dataset.prerequisite) || "";
    el.addEventListener("input", () => evidenceDrafts.set(feature + ":" + el.dataset.prerequisite, el.value));
  });

  bindOptionCardClicks(mount, {
    onSelect: (qid, val) => {
      drafts.set(qid, { answer: val, supplement: $("mission-supplement-" + qid)?.value || "" });
    },
  });

  const action = (fn) => async (ev) => {
    const button = ev.currentTarget;
    if (!active() || !button || button.disabled) return;
    button.disabled = true;
    try {
      await fn();
    } catch (err) {
      if (active()) toast(err.message);
    } finally {
      if (active()) button.disabled = false;
    }
  };

  const proceed = async (retryFailed = false) => {
    const payload = retryFailed
      ? { expected_revision: mission.revision, retry_failed: true }
      : { expected_revision: mission.revision };
    const result = await api(`/vernal-api/missions/${encodeURIComponent(feature)}/continue`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!active()) return;
    evidence = result.preflight || null;
    if (evidence && !evidence.ready) showChecks(evidence);
    await refresh();
  };

  $("mission-select")?.addEventListener("change", (ev) => {
    selected = ev.target.value;
    drafts.clear();
    evidence = null;
    refresh();
  });
  $("mission-refresh")?.addEventListener("click", () => refresh());
  $("mission-brief")?.addEventListener("input", (ev) => {
    draft = ev.target.value;
  });
  $("mission-save")?.addEventListener(
    "click",
    action(async () => {
      const saved = await api("/vernal-api/missions", {
        method: "POST",
        body: JSON.stringify({
          feature_id: feature,
          brief: $("mission-brief").value,
          intent: "feature",
          expected_revision: 0,
        }),
      });
      if (!active()) return;
      selected = saved.feature_id;
      draft = "";
      const result = await api(`/vernal-api/missions/${encodeURIComponent(feature)}/continue`, {
        method: "POST",
        body: JSON.stringify({ expected_revision: saved.revision }),
      });
      if (active()) {
        evidence = result.preflight || null;
        if (evidence && !evidence.ready) showChecks(evidence);
        await refresh();
      }
    })
  );
  $("mission-continue")?.addEventListener("click", action(() => proceed(false)));
  $("mission-retry-failed")?.addEventListener("click", action(() => proceed(true)));

  mount.querySelectorAll("[data-question],[data-supplement]").forEach((el) =>
    el.addEventListener("input", () => {
      const id = Number(el.dataset.question || el.dataset.supplement);
      drafts.set(id, {
        answer: $("mission-answer-" + id)?.value || "",
        supplement: $("mission-supplement-" + id)?.value || "",
      });
    })
  );

  const submit = async (questions) => {
    const answers = questions.map((q) => {
      const answer = $("mission-answer-" + q.clarify_id)?.value || "";
      const supplement = $("mission-supplement-" + q.clarify_id)?.value || "";
      if (!answer.trim()) throw new Error("请先回答：" + q.question);
      if (codepointLength(answer) > 10000 || codepointLength(supplement) > 10000) {
        throw new Error("回答和补充说明各不能超过 10000 字");
      }
      return { clarify_id: q.clarify_id, answer, supplement };
    });
    const result = await api(`/vernal-api/missions/${encodeURIComponent(feature)}/answers`, {
      method: "POST",
      body: JSON.stringify({ expected_rev_id: mission.spec_rev_id, answers }),
    });
    if (!active()) return;
    evidence = result.preflight || null;
    drafts.clear();
    lastDiff = { feature, revision: result.spec_rev_id, diff: result.diff };
    if (result.continuation_error) toast("回答已保存，后续评估尚未启动：" + result.continuation_error);
    await refresh();
    if (getActiveProjectId() === pid && selected === feature) showDiff();
  };

  $("mission-answers")?.addEventListener("click", action(() => submit(blocking)));
  mount.querySelectorAll("[data-default-save]").forEach((btn) =>
    btn.addEventListener("click", action(() => submit(defaults.filter((q) => q.clarify_id === Number(btn.dataset.defaultSave)))))
  );
  mount.querySelectorAll("[data-evidence-save]").forEach((btn) =>
    btn.addEventListener(
      "click",
      action(async () => {
        await api(`/vernal-api/missions/${encodeURIComponent(feature)}/prerequisites`, {
          method: "POST",
          body: JSON.stringify({
            expected_revision: mission.revision,
            key: btn.dataset.evidenceSave,
            evidence: mount.querySelector(`[data-prerequisite="${btn.dataset.evidenceSave}"]`).value,
          }),
        });
        if (active()) await refresh();
      })
    )
  );
  $("mission-publish")?.addEventListener(
    "click",
    action(async () => {
      await api(`/vernal-api/specifications/${encodeURIComponent(feature)}/publish`, {
        method: "POST",
        body: JSON.stringify({ expected_hashes: mission.packages.map((p) => p.compiled_task_hash) }),
      });
      if (active()) await refresh();
    })
  );
  $("mission-convert-profile")?.addEventListener(
    "click",
    action(async () => {
      const ca = mission.config_alignment;
      if (!ca?.can_convert_to_recommended) return;
      await api(`/vernal-api/missions/${encodeURIComponent(feature)}/convert-profile`, {
        method: "POST",
        body: JSON.stringify({
          expected_revision: mission.revision,
          target_preset: ca.recommended_preset,
          target_process: ca.recommended_process,
          reason: "负责人确认切换至当前推荐轻量配置",
        }),
      });
      if (active()) await refresh();
    })
  );
  $("mission-recover")?.addEventListener(
    "click",
    action(async () => {
      await api("/vernal-api/missions/recover", { method: "POST", body: "{}" });
      if (active()) await refresh();
    })
  );
  $("mission-home")?.addEventListener("click", () => root().querySelector('[data-view="overview"]')?.click());
}
