import { $, actorName, api, esc, projectQuerySuffix, toast } from "./api.js";

const MILESTONE_STATUS_LABELS = {
  PENDING: "进行中",
  INTEGRATING: "集成验证中",
  AWAITING_MERGE: "待验收交付",
  MERGED: "已交付",
  FAILED: "集成失败",
};

function deliveryHistory(state, milestoneId) {
  return (state.deliveries || [])
    .filter((d) => d.milestone_id === milestoneId)
    .map((d) => {
      const version = Number(d.version_no);
      if (d.collab_mode === "files") {
        return `<a class="btn btn-sm" download href="/vernal-api/milestones/${encodeURIComponent(milestoneId)}/files.zip?version=${version}${projectQuerySuffix("&")}">下载 v${version} ZIP</a>`;
      }
      return `<div class="delivery-row">v${version} <code>${esc(d.archive_branch)}</code> · <code>${esc(d.rolling_branch)}</code>
      ${d.compare_url ? `<a href="${esc(d.compare_url)}" target="_blank" rel="noopener">查看合并请求</a>` : ""}</div>`;
    })
    .join("");
}

export function updateInboxBadges(count) {
  const txt = count > 0 ? String(count) : "";
  for (const id of ["nav-inbox-cnt", "vernal-inbox-badge", "vernal-subtab-inbox-badge"]) {
    const el = document.getElementById(id) || $(id);
    if (!el) continue;
    el.textContent = txt;
    el.classList.toggle("hidden", count === 0);
  }
}

export async function refreshInbox(state, onRefresh, onOpenTask, onOpenReport) {
  const el = $("inbox-list");
  const msEl = $("milestone-list");
  const data = await api("/vernal-api/inbox");

  const items = [];
  if (data.plan_pending) {
    items.push(`<div class="adr-card gate-card-warn">
      <div class="task-top"><strong>立项蓝图待批准</strong><span class="status-pill PLANNED">PLANNED</span></div>
      <p class="muted">研发总监已完成模块划分与任务路线图，确认后自动进入流水线调度。</p>
      <div class="btn-group">
        <button type="button" class="btn btn-primary btn-sm" id="inbox-approve-start">批准并启动研发</button>
        <button type="button" class="btn btn-sm" id="inbox-approve-plan">仅批准蓝图</button>
      </div>
    </div>`);
  }

  for (const gate of data.process_gates) {
    items.push(`<div class="adr-card"><strong>${esc(gate.gate_id)}</strong> · ${esc(gate.scope_id)}</div>`);
  }
  for (const review of data.reviews) {
    items.push(`<div class="adr-card"><strong>人工 Diff 审查 #${esc(review.review_id)}</strong> · ${esc(review.scope_id)}</div>`);
  }

  for (const t of data.fused_tasks || []) {
    items.push(`<div class="adr-card gate-card-err">
      <div class="task-top">
        <strong>[异常挂起接管] ${esc(t.task_id)} · ${esc(t.title)}</strong>
        <span class="status-pill FUSED">FUSED (${t.retry_count}/${t.max_retries})</span>
      </div>
      <p class="muted">工作区：<code>${esc(t.worktree_path || "远端沙箱")}</code></p>
      <pre>${esc(t.failure_reason || t.last_feedback || "无详细报错日志")}</pre>
      <textarea id="steer-${esc(t.task_id)}" rows="2" class="full-textarea" placeholder="填写给编码智能体的排障指导意见…"></textarea>
      <div class="inline-form card-mt">
        <button type="button" class="btn btn-primary btn-sm" data-steer="${esc(t.task_id)}" data-vonly="0">指导并继续执行</button>
        <button type="button" class="btn btn-sm" data-steer="${esc(t.task_id)}" data-vonly="1">人工已修改，仅重跑验证</button>
        <button type="button" class="btn btn-sm" data-open-task="${esc(t.task_id)}">查看详情</button>
      </div>
    </div>`);
  }

  for (const m of data.awaiting_milestones || []) {
    items.push(`<div class="adr-card gate-card-ok">
      <div class="task-top"><strong>[里程碑验收签字] ${esc(m.milestone_id)} · ${esc(m.title)}</strong><span class="status-pill AWAITING_MERGE">AWAITING_MERGE</span></div>
      <p class="muted">${esc(m.goal)}</p>
      <div class="btn-group">
        ${deliveryHistory(state, m.milestone_id)}
        <button type="button" class="btn btn-primary btn-sm" data-merge="${esc(m.milestone_id)}">确认验收并交付</button>
        ${m.report_path ? `<button type="button" class="btn btn-sm" data-report="${esc(m.milestone_id)}">查看集成报告</button>` : ""}
      </div>
    </div>`);
  }

  if (el) {
    el.innerHTML = items.length ? items.join("") : `<div class="empty-hint">当前无待处理审批或挂起任务。</div>`;
    $("inbox-approve-plan")?.addEventListener("click", async () => {
      await api("/vernal-api/plan/approve", { method: "POST", body: JSON.stringify({ actor: actorName() }) });
      toast("立项蓝图已批准");
      onRefresh();
    });
    $("inbox-approve-start")?.addEventListener("click", async () => {
      await api("/vernal-api/plan/approve", { method: "POST", body: JSON.stringify({ actor: actorName() }) });
      await api("/vernal-api/scheduler/start", { method: "POST" });
      toast("蓝图已批准并启动自动研发流水线");
      onRefresh();
    });
    el.querySelectorAll("[data-steer]").forEach((b) => {
      b.addEventListener("click", async () => {
        const tid = b.dataset.steer;
        await api(`/vernal-api/tasks/${encodeURIComponent(tid)}/steer`, {
          method: "POST",
          body: JSON.stringify({ actor: actorName(), note: $(`steer-${tid}`)?.value || "", verify_only: b.dataset.vonly === "1" }),
        });
        toast(`${tid} 已恢复就绪队列`);
        onRefresh();
      });
    });
    el.querySelectorAll("[data-open-task]").forEach((b) => {
      b.addEventListener("click", () => onOpenTask(b.dataset.openTask, "trace"));
    });
    el.querySelectorAll("[data-merge]").forEach((b) => {
      b.addEventListener("click", async () => {
        const mid = b.dataset.merge;
        if (!window.confirm(`确认通过里程碑 ${mid} 验收并写入正式交付产物？`)) return;
        const result = await api(`/vernal-api/milestones/${encodeURIComponent(mid)}/merge`, {
          method: "POST",
          body: JSON.stringify({ actor: actorName() }),
        });
        toast(result.delivery_branch ? `已交付至分支 ${result.delivery_branch}` : `里程碑 ${mid} 已完成合入`);
        onRefresh();
      });
    });
    el.querySelectorAll("[data-report]").forEach((b) => {
      b.addEventListener("click", async () => {
        const r = await api(`/vernal-api/milestones/${encodeURIComponent(b.dataset.report)}/report`);
        onOpenReport(`集成报告 · ${r.milestone_id}`, r.report);
      });
    });
  }

  if (msEl && state) {
    const msList = state.milestones || [];
    msEl.innerHTML = msList.length
      ? msList
          .map((m) => {
            const matrix = m.commit_matrix_json ? JSON.parse(m.commit_matrix_json) : null;
            const ciBadge = m.ci_status
              ? `<span class="status-pill ${m.ci_status === "SUCCESS" ? "PASS" : m.ci_status === "FAILURE" ? "FAIL" : "RUNNING"}">CI: ${esc(m.ci_status)}</span>`
              : "";
            return `<div class="adr-card">
              <div class="task-top">
                <strong>${esc(m.milestone_id)} · ${esc(m.title)}</strong>
                <span class="btn-group">${ciBadge}<span class="status-pill ${esc(m.status)}">${esc(MILESTONE_STATUS_LABELS[m.status] || m.status)}</span></span>
              </div>
              <p class="muted">${esc(m.goal)} · 集成命令：<code>${esc(m.integration_cmd || "无")}</code></p>
              ${m.failure_reason ? `<pre>${esc(m.failure_reason)}</pre>` : ""}
              ${matrix ? `<details class="step-out"><summary>提交指纹矩阵 (${Object.keys(matrix).length} 项)</summary><pre>${esc(JSON.stringify(matrix, null, 2))}</pre></details>` : ""}
              <div class="btn-group card-mt">
                ${m.status === "AWAITING_MERGE" ? `<button type="button" class="btn btn-primary btn-sm" data-m-merge="${esc(m.milestone_id)}">确认验收并交付</button>` : ""}
                ${m.status === "FAILED" ? `<button type="button" class="btn btn-primary btn-sm" data-m-reint="${esc(m.milestone_id)}">重新执行集成</button>` : ""}
                ${m.status === "MERGED" && m.preview_entry ? `<a class="btn btn-sm" target="_blank" rel="noopener" href="/vernal-api/preview/${encodeURIComponent(state.project_key)}/${encodeURIComponent(m.milestone_id)}/${m.preview_entry.split("/").map(encodeURIComponent).join("/")}">静态沙箱预览</a>` : ""}
                ${deliveryHistory(state, m.milestone_id)}
                ${m.delivery_branch ? `<code>交付分支 ${esc(m.delivery_branch)}</code>` : ""}
                ${m.status === "MERGED" && state.settings.collaboration_mode === "files" ? `<a class="btn btn-sm" href="/vernal-api/milestones/${encodeURIComponent(m.milestone_id)}/files.zip${projectQuerySuffix("?")}" download>下载成品包 (ZIP)</a>` : ""}
                ${m.report_path ? `<button type="button" class="btn btn-sm" data-m-report="${esc(m.milestone_id)}">集成报告</button>` : ""}
              </div>
            </div>`;
          })
          .join("")
      : `<div class="muted">尚无里程碑记录。</div>`;
    msEl.querySelectorAll("[data-m-merge]").forEach((b) =>
      b.addEventListener("click", async () => {
        const mid = b.dataset.mMerge;
        if (!window.confirm(`确认通过里程碑 ${mid} 验收并交付？`)) return;
        const result = await api(`/vernal-api/milestones/${encodeURIComponent(mid)}/merge`, {
          method: "POST",
          body: JSON.stringify({ actor: actorName() }),
        });
        toast(result.delivery_branch ? `已交付至分支 ${result.delivery_branch}` : "已完成合入");
        onRefresh();
      })
    );
    msEl.querySelectorAll("[data-m-reint]").forEach((b) =>
      b.addEventListener("click", async () => {
        await api(`/vernal-api/milestones/${encodeURIComponent(b.dataset.mReint)}/reintegrate`, {
          method: "POST",
          body: JSON.stringify({ actor: actorName() }),
        });
        toast("已重置集成状态");
        onRefresh();
      })
    );
    msEl.querySelectorAll("[data-m-report]").forEach((b) =>
      b.addEventListener("click", async () => {
        const r = await api(`/vernal-api/milestones/${encodeURIComponent(b.dataset.mReport)}/report`);
        onOpenReport(`集成报告 · ${r.milestone_id}`, r.report);
      })
    );
  }
}

/**
 * 右侧只读服务健康与环境状态面板（不暴露 6 项可编辑 LoopForge 底层连接参数）
 */
export async function refreshRuntimePanel(onRefresh) {
  const el = $("runtime-panel");
  if (!el) return;
  try {
    const st = await api("/vernal-api/runtime/status");
    const lf = st.loopforge || {};
    const gt = st.gitea || {};
    const runners = Number(st.runners_online_count || 0);
    const wfCount = (st.workflows || []).length;

    const lfTone = lf.reachable && lf.authenticated ? "ok" : lf.reachable ? "warn" : "muted";
    const lfLabel = lf.reachable && lf.authenticated ? "已就绪" : lf.reachable ? "待同步凭据" : "离线";
    const lfDetail = lf.authenticated
      ? `在线执行机 ${runners} 台 · 工序模板 ${wfCount} 套`
      : lf.reachable
        ? "底座可达，尚未同步当前账号登录凭据"
        : `当前运行模式：${st.runtime_backend || "local"}`;

    const gtTone = gt.reachable ? "ok" : "muted";
    const gtLabel = gt.reachable ? "在线" : "未启动";
    const gtDetail = gt.reachable ? gt.url || "http://127.0.0.1:3000" : "本地文件交付模式可不启用 Gitea";

    el.innerHTML = `
      <div class="vset-health-row">
        <div class="vset-health-main">
          <div class="vset-health-title">
            <span class="vset-pool-dot ${lfTone}"></span>
            <strong>Vernal 执行底座</strong>
          </div>
          <span class="vset-health-meta">${esc(lfDetail)}</span>
        </div>
        <div class="vset-health-right">
          <span class="vset-state-pill ${lfTone}">${esc(lfLabel)}</span>
          ${lf.reachable && !lf.authenticated ? `<button type="button" id="rt-auto-bind" class="btn btn-sm btn-primary">同步登录态</button>` : ""}
        </div>
      </div>

      <div class="vset-health-row">
        <div class="vset-health-main">
          <div class="vset-health-title">
            <span class="vset-pool-dot ${gtTone}"></span>
            <strong>内置代码托管（Gitea）</strong>
          </div>
          <span class="vset-health-meta">${esc(gtDetail)}</span>
        </div>
        <div class="vset-health-right">
          <span class="vset-state-pill ${gtTone}">${esc(gtLabel)}</span>
          ${gt.reachable && gt.repo_url ? `<a class="btn btn-sm" href="${esc(gt.repo_url)}" target="_blank" rel="noopener">仓库 ↗</a>` : ""}
        </div>
      </div>

      <div class="vset-health-row">
        <div class="vset-health-main">
          <div class="vset-health-title">
            <span class="vset-pool-dot ${runners > 0 ? "ok" : "muted"}"></span>
            <strong>在线执行机</strong>
          </div>
          <span class="vset-health-meta">${runners > 0 ? `当前共有 ${runners} 台 Runner 在线接单` : "当前无远端 Runner 在线"}</span>
        </div>
        <div class="vset-health-right">
          <span class="vset-state-pill ${runners > 0 ? "ok" : ""}">${runners} 台</span>
        </div>
      </div>

      ${st.auth_error ? `<div class="launcher-error" role="alert">鉴权提示：${esc(st.auth_error)}</div>` : ""}
    `;

    $("rt-auto-bind")?.addEventListener("click", async () => {
      try {
        const res = await api("/vernal-api/runtime/bind", { method: "POST" });
        toast(`已同步当前账号 ${res.login} 凭据`);
        await refreshRuntimePanel(onRefresh);
        onRefresh?.();
      } catch (err) {
        toast(`同步失败：${err.message}`);
      }
    });
  } catch (err) {
    el.innerHTML = `<div class="vdd-empty-inline">状态检测暂不可用：${esc(err.message)}</div>`;
  }
}
