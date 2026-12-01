import { $, actorName, api, esc, fmtElapsed, getActiveProjectId, projectQuerySuffix, root, setLoggedInUser, toast } from "./api.js";
import { bindCouncilActions, refreshCouncil } from "./council.js";
import { renderDAG } from "./dag.js";
import { handleLiveDrawerEvent, initDrawer, openReportModal, openTaskDrawer } from "./drawer.js";
import { isDocumentHidden } from "./execution-stream.js";
import { initLauncher } from "./launcher.js";
import { pollMissionExecution } from "./mission-execution.js";
import { renderDocsAndPlan, renderGoalBar, renderRoster, renderSquadColumns } from "./roster.js";
import { refreshInbox, refreshRuntimePanel, updateInboxBadges } from "./runtime.js";
import { pollOpenTaskStreams, renderStageDrilldown, resetDrilldownProject } from "./stage-drilldown.js";
import { initSteering, renderSteering } from "./steering.js";
import { createTimeline } from "./timeline.js";

let state = null;
let liveProgress = null;
let _liveProgressInFlight = false;
let slices = [];
let planDoc = null;
let lastEventId = 0;
let activeView = "overview";
let activeAuxPanel = "";
const timeline = createTimeline(openTaskDrawer);
let launcher = null;
let _refreshTimer = null;

function renderOverviewDrilldown() {
  renderStageDrilldown(state, liveProgress, {
    onRefresh: refresh,
    onOpenTask: openTaskDrawer,
    onSwitchView: switchView,
  });
}

async function refreshLiveProgress() {
  if (_liveProgressInFlight || !state || state.workspace_initialized === false) return;
  _liveProgressInFlight = true;
  try {
    liveProgress = await api("/vernal-api/runtime/live-progress");
    renderOverviewDrilldown();
  } catch {
    renderOverviewDrilldown();
  } finally {
    _liveProgressInFlight = false;
  }
}

$("vov-aux-bar")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-aux-panel]");
  if (!btn) return;
  const key = btn.dataset.auxPanel;
  activeAuxPanel = activeAuxPanel === key ? "" : key;
  $("vov-aux-bar")?.querySelectorAll("[data-aux-panel]").forEach((b) => {
    const on = b.dataset.auxPanel === activeAuxPanel;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
  });
  for (const name of ["dag", "roster", "timeline", "evo"]) {
    const panel = $(`vov-panel-${name}`);
    if (panel) panel.hidden = activeAuxPanel !== name;
  }
  if (activeAuxPanel === "evo" && $("evolution-rail-card")) {
    $("evolution-rail-card").hidden = false;
  }
});

function buildModelOptionsForPool(poolMode) {
  const pub = state?.runner_summary?.pools?.public_docker || {};
  if (poolMode === "public_docker") {
    const defModel = pub.default_model || "deepseek-chat";
    const reasonModel = pub.reasoning_model || "deepseek-reasoner";
    const opts = [
      { value: "auto::", label: `公共沙箱自动选择（默认 ${defModel}）` },
      { value: `dsh::${defModel}`, label: `DeepSeek Harness · ${defModel}` },
    ];
    if (reasonModel && reasonModel !== defModel) {
      opts.push({ value: `dsh::${reasonModel}`, label: `DeepSeek Harness · ${reasonModel}` });
    }
    opts.push({ value: `opencode::${defModel}`, label: `OpenCode · ${defModel}` });
    return opts;
  }
  return [
    { value: "auto::", label: "自动选用本机已就绪执行器（推荐）" },
    { value: "codex::", label: "Codex CLI（默认模型）" },
    { value: "claude-code::", label: "Claude Code（默认模型）" },
    { value: "opencode::", label: "OpenCode（默认模型）" },
    { value: "dsh::", label: "DeepSeek Harness（默认模型）" },
    { value: "codebuddy::", label: "CodeBuddy（默认模型）" },
  ];
}

function syncModelOptions(poolMode, currentHarness, currentModel) {
  const select = $("cfg-default-model");
  if (!select) return;
  const options = buildModelOptionsForPool(poolMode);
  const desiredVal = `${currentHarness || "auto"}::${currentModel || ""}`;
  select.innerHTML = options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join("");
  if (options.some((o) => o.value === desiredVal)) {
    select.value = desiredVal;
  } else if (currentHarness && currentHarness !== "auto" && currentModel) {
    const customLabel = `${currentHarness} · ${currentModel}`;
    const opt = document.createElement("option");
    opt.value = desiredVal;
    opt.textContent = customLabel;
    select.append(opt);
    select.value = desiredVal;
  } else {
    select.value = options[0].value;
  }
}

function updateHarnessCompatHint() {
  const el = $("cfg-harness-compat-hint");
  if (!el || !state) return;
  const rs = state.runner_summary || {};
  const selectedPool = $("cfg-pool")?.value || state.settings?.execution_pool || "local_runner";
  const effectivePool = selectedPool === "auto" ? rs.effective_pool || "local_runner" : selectedPool;
  const rawVal = $("cfg-default-model")?.value || "auto::";
  const [harness] = rawVal.split("::");
  const localRt = rs.pools?.local_runner?.runtimes || state.runtimes || {};
  const labels = { codex: "Codex", "claude-code": "Claude Code", codebuddy: "CodeBuddy", opencode: "OpenCode", dsh: "DeepSeek Harness" };
  const installed = Object.keys(labels).filter((k) => localRt?.[k]?.installed).map((k) => labels[k]);

  el.classList.remove("vset-compat-warn");
  if (effectivePool === "public_docker") {
    el.textContent = "公共 Docker 沙箱内置 DeepSeek Harness 与 OpenCode，使用平台共享额度。";
    return;
  }
  if (harness !== "auto" && localRt?.[harness] && !localRt[harness].installed) {
    el.classList.add("vset-compat-warn");
    el.textContent = `当前本机未检测到 ${labels[harness] || harness}（本机已检测：${installed.join("、") || "无"}）。`;
    return;
  }
  el.textContent = installed.length ? `本机已检测：${installed.join("、")}` : "将使用本机已登录的 CLI 执行器。";
}

const viewHooks = {
  onOverviewRender: null,
  onCouncilOpen: null,
  onInboxOpen: null,
  onRuntimeOpen: null,
};
export function registerViewHooks(hooks) {
  for (const [k, fn] of Object.entries(hooks)) {
    const prev = viewHooks[k];
    viewHooks[k] = prev
      ? (...args) => {
          prev(...args);
          fn(...args);
        }
      : fn;
  }
}

export function switchView(rawView) {
  const view = rawView === "docs" ? "council" : rawView;
  activeView = view;
  root().querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  root().querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${view}`));
  const stage = document.getElementById("vernalStage");
  if (stage) {
    for (const panel of stage.querySelectorAll(".v-subview")) {
      panel.classList.toggle("active", panel.id === `view-${view}`);
    }
    for (const tab of document.querySelectorAll("[data-vernal-tab]")) {
      tab.classList.toggle("active", tab.dataset.vernalTab === view);
    }
  }
  if (!state) return;
  if (view === "overview") {
    renderOverviewDrilldown();
    refreshLiveProgress();
  } else if (view === "council") {
    refreshCouncil(openTaskDrawer);
    refreshDocs();
    viewHooks.onCouncilOpen?.(state, refresh);
  } else if (view === "inbox") {
    refreshInbox(state, refresh, openTaskDrawer, openReportModal);
    viewHooks.onInboxOpen?.(state, refresh, openTaskDrawer);
  } else if (view === "runtime") {
    populateAgentConfigForm();
    refreshRuntimePanel(refresh);
    viewHooks.onRuntimeOpen?.(state, refresh);
  }
}

function syncPoolModeButtons(mode) {
  const eff = mode === "public_docker" ? "public_docker" : mode === "local_runner" ? "local_runner" : state?.runner_summary?.effective_pool || "local_runner";
  if ($("cfg-pool")) $("cfg-pool").value = mode || "local_runner";
  $("vset-pool-seg")?.querySelectorAll("[data-pool-mode]").forEach((btn) => {
    const on = btn.dataset.poolMode === eff;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-checked", on ? "true" : "false");
  });
  updateHarnessCompatHint();
}

$("vset-pool-seg")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-pool-mode]");
  if (!btn) return;
  const chosenPool = btn.dataset.poolMode;
  syncPoolModeButtons(chosenPool);
  syncModelOptions(chosenPool, "auto", "");
  if ($("agent-config-form")) $("agent-config-form")._editing = true;
});

async function refreshDocs() {
  try {
    const [s, p] = await Promise.all([api("/vernal-api/slices"), api("/vernal-api/plan")]);
    slices = s;
    planDoc = p;
    renderDocsAndPlan(state, planDoc, slices, openTaskDrawer);
  } catch {}
}

export async function refresh() {
  const [nextState, inbox] = await Promise.all([api("/vernal-api/state"), api("/vernal-api/inbox")]);
  state = nextState;
  updateInboxBadges(inbox.count);
  renderAll();
  document.dispatchEvent(new CustomEvent("vernal-state", { detail: state }));
}

function scheduleRefresh(delayMs = 150) {
  if (_refreshTimer) return;
  _refreshTimer = setTimeout(() => {
    _refreshTimer = null;
    refresh().catch(() => {});
  }, delayMs);
}

const PROJECT_STATUS_LABELS = {
  CREATED: "已创建",
  INGESTED: "已摄入需求",
  SPECIFIED: "规格已定义",
  PLANNED: "待确认方案",
  APPROVED: "待启动研发",
  RUNNING: "研发中",
  STALLED: "需处理",
  COMPLETED: "已交付",
};

function renderAll() {
  if (!state) return;
  window.__vernalLastState = state;
  setLoggedInUser(state.current_user || "");

  $("project-name").textContent = `${state.name}`;
  const st = $("project-status");
  if (st) {
    st.textContent = state.planning ? "规划中" : PROJECT_STATUS_LABELS[state.status] || state.status;
    st.className = `status-pill ${state.planning ? "RUNNING" : state.status}`;
  }

  const srcPill = $("project-source-pill");
  if (srcPill) {
    const modeLabels = {
      local_folder: state.settings?.collaboration_mode === "git" ? "本地 Git" : "本地目录",
      host_link: "远程目录",
      git_repo: "Git 仓库",
      import_folder: "导入目录",
      scratch: state.settings?.collaboration_mode === "git" ? "Git 交付" : "文件交付",
    };
    const baseTxt = modeLabels[state.source_mode] || "文件交付";
    srcPill.textContent = state.git_branch ? `${baseTxt} · ${state.git_branch}` : baseTxt;
    srcPill.title = state.workspace_root || "";
    srcPill.classList.remove("hidden");
  }

  if ($("side-backend")) {
    const isLf = state.settings?.runtime_backend === "loopforge";
    $("side-backend").textContent = isLf ? "标准底座" : "本地模式";
    $("side-backend").className = `tag ${isLf ? "ok" : ""}`;
  }

  const rt = state.runtimes || {};
  const rs = state.runner_summary || {};
  if ($("pool-pill")) {
    $("pool-pill").textContent =
      rs.effective_pool === "public_docker" ? "公共 Docker" : rs.effective_pool === "local_runner" ? "本机执行器" : "本地执行";
  }

  const pool = rs.pools?.public_docker;
  if ($("pool-status")) {
    const activePoolLabel = rs.effective_pool === "public_docker" ? "公共 Docker" : "本机执行器";
    $("pool-status").textContent = `当前生效：${activePoolLabel}`;
  }

  const localPoolRt = rs.pools?.local_runner?.runtimes || rt;
  const localOnline = Boolean(rs.pools?.local_runner?.online ?? (rs.online_count > 0 || state.settings?.runtime_backend === "local"));
  const localHosts = (rs.pools?.local_runner?.runner_names || rs.runner_names || []).filter(Boolean);
  if ($("vset-local-dot")) $("vset-local-dot").className = `vset-pool-dot ${localOnline ? "ok" : "warn"}`;
  if ($("vset-local-status")) {
    $("vset-local-status").textContent = localOnline ? "在线" : "离线";
    $("vset-local-status").className = `vset-state-pill ${localOnline ? "ok" : "warn"}`;
  }
  if ($("vset-local-hosts")) {
    $("vset-local-hosts").textContent = localHosts.length
      ? localHosts.join("、")
      : state.settings?.runtime_backend === "local"
        ? "本地运行模式"
        : "未检测到在线 Runner";
  }

  const localRtBox = $("vset-local-runtimes");
  if (localRtBox) {
    const entries = [
      ["codex", "Codex"],
      ["claude-code", "Claude Code"],
      ["opencode", "OpenCode"],
      ["dsh", "DeepSeek"],
      ["codebuddy", "CodeBuddy"],
    ];
    localRtBox.innerHTML = entries
      .map(([k, label]) => {
        const info = localPoolRt?.[k] || {};
        const cls = !info.installed ? "" : info.ready ? "ok" : "warn";
        const statusTxt = !info.installed ? "未安装" : info.ready ? "就绪" : "待配置";
        return `<span class="vset-rt-chip ${cls}"><i></i><span>${esc(label)}</span><em>${esc(statusTxt)}</em></span>`;
      })
      .join("");
  }

  if (pool) {
    const projReady = Boolean(pool.project_ready);
    const pubWarn = Boolean(pool.image_ready || pool.key_configured);
    if ($("vset-public-dot")) $("vset-public-dot").className = `vset-pool-dot ${projReady ? "ok" : pubWarn ? "warn" : ""}`;
    if ($("vset-public-status")) {
      $("vset-public-status").textContent = projReady ? "可用" : !pool.image_ready ? "未构建" : !pool.key_configured ? "待配置" : "待授权";
      $("vset-public-status").className = `vset-state-pill ${projReady ? "ok" : "warn"}`;
    }
    if ($("vset-public-image")) {
      $("vset-public-image").textContent = pool.default_model ? `默认模型 ${pool.default_model}` : "托管隔离沙箱与共享额度";
    }
    const authStrip = $("vset-public-auth-strip");
    const authText = $("vset-public-auth-text");
    const authBtn = $("btn-authorize-pool-project");
    if (authStrip && authText && authBtn) {
      const needAuth = Boolean(pool.identity_configured && pool.project_authorized === false && pool.can_authorize);
      authStrip.hidden = !needAuth;
      if (needAuth) {
        authText.textContent = `公共账号 ${pool.service_login || ""} 尚未加入本项目成员`;
        authBtn.classList.remove("hidden");
      }
    }
  }

  if (!$("agent-config-form")?._editing) {
    syncPoolModeButtons(state.settings?.execution_pool || "local_runner");
  }
  updateHarnessCompatHint();

  const effHint = $("cfg-effective-hint");
  if (effHint && state.settings) {
    effHint.textContent = `当前默认：${state.settings.effective_harness || "auto"}${state.settings.model ? " · " + state.settings.model : ""}`;
  }

  const u = state.usage_total || { input: 0, cached: 0, output: 0 };
  if ($("usage-pill")) $("usage-pill").textContent = `${(u.input + u.output).toLocaleString()} Tokens`;

  const uninitialized = state.workspace_initialized === false;
  $("btn-launcher-toggle")?.classList.toggle("btn-primary", uninitialized);
  $("btn-stop")?.classList.toggle("hidden", !state.scheduler_running);

  launcher?.syncAutoOpen(state);

  if ($("plan-summary")) $("plan-summary").textContent = state.plan_summary || "尚未生成规划";

  const cc = $("nav-council-cnt");
  if (cc) {
    cc.textContent = String(state.council_count || 0);
    cc.classList.toggle("hidden", !(state.council_count > 0));
  }
  const tc = $("nav-task-cnt");
  if (tc) {
    tc.textContent = String((state.tasks || []).length);
    tc.classList.toggle("hidden", !(state.tasks || []).length);
  }

  renderGoalBar(state);
  renderOverviewDrilldown();
  if (activeView === "overview") refreshLiveProgress();
  renderSteering(state, { onRefresh: refresh, onSelectTask: openTaskDrawer });
  renderDAG(state, openTaskDrawer);
  renderRoster(state, openTaskDrawer);
  renderSquadColumns(state, openTaskDrawer);
  viewHooks.onOverviewRender?.(state, refresh, switchView);
  if (activeView === "council") renderDocsAndPlan(state, planDoc, slices, openTaskDrawer);
  if (activeView === "inbox") {
    refreshInbox(state, refresh, openTaskDrawer, openReportModal);
    viewHooks.onInboxOpen?.(state, refresh, openTaskDrawer);
  }
  if (activeView === "runtime" && !$("agent-config-form")?._editing) {
    populateAgentConfigForm();
  }
}

root().querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});

$("btn-council-trace")?.addEventListener("click", () => openTaskDrawer("_council_director", "trace"));
$("btn-planner-trace")?.addEventListener("click", () => openTaskDrawer("_planner", "trace"));
$("btn-refresh-inbox")?.addEventListener("click", () => {
  refreshInbox(state, refresh, openTaskDrawer, openReportModal);
  viewHooks.onInboxOpen?.(state, refresh, openTaskDrawer);
});

$("btn-ingest")?.addEventListener("click", async () => {
  try {
    const r = await api("/vernal-api/ingest", { method: "POST" });
    toast(`已摄入 ${r.slices} 个资料切片`);
    await refresh();
    if (activeView === "council") refreshDocs();
  } catch (err) {
    toast(`摄入失败：${err.message}`);
  }
});

$("btn-stop")?.addEventListener("click", async () => {
  if (!window.confirm("确认暂停当前研发调度吗？正在执行的任务将在当前步骤结束后安全停机。")) return;
  await api("/vernal-api/scheduler/stop", { method: "POST" });
  toast("已发送暂停调度信号");
  await refresh();
});

// 轻量文本计时跳秒（不重绘 DAG）
setInterval(() => {
  root().querySelectorAll(".elapsed[data-start]").forEach((el) => {
    el.textContent = fmtElapsed(el.dataset.start);
  });
}, 1000);

// 概览页自动轮询节点进度（隐藏标签页降频）
setInterval(() => {
  if (isDocumentHidden() || activeView !== "overview" || !state || state.workspace_initialized === false) return;
  const hasWatchable =
    state.scheduler_running ||
    state.status === "RUNNING" ||
    (state.tasks || []).some((t) => ["IN_PROGRESS", "VERIFYING", "REVIEWING", "FUSED"].includes(t.status));
  if (hasWatchable) refreshLiveProgress();
}, 10000);

setInterval(() => {
  if (!state || state.workspace_initialized === false) return;
  if (activeView === "council") pollMissionExecution();
  if (activeView === "overview") pollOpenTaskStreams();
}, 4000);

document.addEventListener("visibilitychange", () => {
  if (!isDocumentHidden() && state && state.workspace_initialized !== false) {
    if (activeView === "overview") pollOpenTaskStreams();
    if (activeView === "council") pollMissionExecution();
  }
});

let activeEventSource = null;

function connectSSE() {
  if (activeEventSource) activeEventSource.close();
  const projectId = getActiveProjectId();
  const es = new EventSource(`/vernal-api/events?after=${lastEventId}${projectQuerySuffix("&")}`);
  activeEventSource = es;
  const isCurrent = () => es === activeEventSource && projectId === getActiveProjectId();
  es.onopen = () => {
    if (!isCurrent()) return;
    timeline.setConnected(true);
    $("sse-indicator")?.classList.add("live");
    if ($("sse-text")) $("sse-text").textContent = "已连接";
  };
  es.onerror = () => {
    if (!isCurrent()) return;
    timeline.setConnected(false);
    $("sse-indicator")?.classList.remove("live");
    if ($("sse-text")) $("sse-text").textContent = "重连中";
  };
  es.onmessage = (e) => {
    if (!isCurrent()) return;
    try {
      const ev = JSON.parse(e.data);
      if (ev.event_id > lastEventId) {
        lastEventId = ev.event_id;
        timeline.append(ev);
        if (ev.event_type === "link.conflict") toast(ev.message);
        handleLiveDrawerEvent(ev);
        if (ev.task_id && state?.tasks) {
          const t = state.tasks.find((x) => x.task_id === ev.task_id);
          if (t) {
            t.latest_activity = {
              event_type: ev.event_type,
              actor: ev.actor,
              message: ev.message,
              created_at: ev.created_at,
            };
            renderSquadColumns(state, openTaskDrawer);
          }
        }
        if (ev.task_id && state?.worker_slots) {
          const slot = state.worker_slots.find((s) => s.task_id === ev.task_id && s.status === "WORKING");
          if (slot) {
            slot.current_action = ev.message;
            renderRoster(state, openTaskDrawer);
          }
        }
        if (ev.event_type.startsWith("council.") && activeView === "council") {
          refreshCouncil(openTaskDrawer);
        }
        if (!ev.event_type.startsWith("agent.")) {
          scheduleRefresh(150);
        }
      }
    } catch {}
  };
}

export async function reloadProjectContext() {
  resetDrilldownProject();
  liveProgress = null;
  await refresh();
  lastEventId = state.recent_events?.at(-1)?.event_id || 0;
  timeline.start(state);
  connectSSE();
  if (activeView === "council") {
    await refreshCouncil(openTaskDrawer);
    await refreshDocs();
    viewHooks.onCouncilOpen?.(state, refresh);
  } else if (activeView === "inbox") {
    await refreshInbox(state, refresh, openTaskDrawer, openReportModal);
    viewHooks.onInboxOpen?.(state, refresh, openTaskDrawer);
  } else if (activeView === "runtime") {
    populateAgentConfigForm();
    await refreshRuntimePanel(refresh);
  }
}

initDrawer();
bindCouncilActions(refresh, openTaskDrawer);
initSteering({ onRefresh: refresh, getState: () => state, onSelectTask: openTaskDrawer });
launcher = initLauncher({
  onProjectReady: async () => {
    await reloadProjectContext();
  },
  onSwitchView: (v) => switchView(v),
});
document.addEventListener("vernal-setup-workspace", (e) => launcher.open("local_folder", e.detail));
$("btn-launcher-toggle")?.addEventListener("click", () => {
  const panel = $("project-launcher");
  if (!panel) return;
  if (panel.hidden) launcher.open();
  else launcher.close();
});

function populateAgentConfigForm() {
  if (!state?.settings || !$("agent-config-form")) return;
  const s = state.settings;
  const poolMode = s.execution_pool === "public_docker" ? "public_docker" : s.execution_pool === "local_runner" ? "local_runner" : state.runner_summary?.effective_pool || "local_runner";
  syncPoolModeButtons(poolMode);
  syncModelOptions(poolMode, s.harness || "auto", s.model || "");
  updateHarnessCompatHint();
}

$("cfg-default-model")?.addEventListener("change", () => {
  if ($("agent-config-form")) $("agent-config-form")._editing = true;
  updateHarnessCompatHint();
});

$("btn-agent-toggle")?.addEventListener("click", () => {
  const menu = $("btn-agent-toggle")?.closest("details");
  if (menu) menu.open = false;
  switchView("runtime");
});

const savedTheme = localStorage.getItem("vernal_theme");
if (savedTheme === "dark" || savedTheme === "light") {
  if (!document.documentElement.dataset.theme) document.documentElement.dataset.theme = savedTheme;
}
function syncThemeButtonLabel() {
  const btn = $("btn-theme-toggle");
  if (!btn) return;
  const isDark = document.documentElement.dataset.theme === "dark";
  btn.textContent = isDark ? "切换浅色主题" : "切换深色主题";
}
syncThemeButtonLabel();
$("btn-theme-toggle")?.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("vernal_theme", next);
  syncThemeButtonLabel();
  const menu = $("btn-theme-toggle")?.closest("details");
  if (menu) menu.open = false;
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    root().querySelectorAll("details.more-actions-menu[open]").forEach((d) => {
      d.open = false;
    });
  }
});
document.addEventListener("click", (e) => {
  root().querySelectorAll("details.more-actions-menu[open]").forEach((d) => {
    if (!d.contains(e.target)) d.open = false;
  });
});

$("btn-agent-rescan")?.addEventListener("click", async () => {
  try {
    const res = await api("/vernal-api/agent/rescan", { method: "POST" });
    toast(`状态已刷新（推荐执行器：${res.preferred_harness || "自动"}）`);
    await refresh();
    await refreshRuntimePanel(refresh);
  } catch (err) {
    toast(`刷新失败：${err.message}`);
  }
});

$("btn-authorize-pool-project")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const res = await api("/vernal-api/runtime/public-pool/authorize-project", { method: "POST" });
    toast(res.already ? `公共账号 ${res.service_login} 已在当前项目成员中` : `已授权公共账号 ${res.service_login}`);
    await refresh();
  } catch (err) {
    toast(`授权失败：${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

$("agent-config-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const btn = $("btn-agent-save");
  const syncAlert = $("vset-sync-alert");
  if (syncAlert) {
    syncAlert.hidden = true;
    syncAlert.innerHTML = "";
  }
  if (btn) btn.disabled = true;
  try {
    const pool = $("cfg-pool")?.value || "local_runner";
    const [harness, model] = ($("cfg-default-model")?.value || "auto::").split("::");
    const res = await api("/vernal-api/agent/config", {
      method: "POST",
      body: JSON.stringify({
        execution_pool: pool,
        harness: harness || "auto",
        model: model || "",
      }),
    });
    $("agent-config-form")._editing = false;
    if (res.synced_loopforge === false && res.sync_error) {
      toast(`配置已保存，工作流同步失败：${res.sync_error}`);
      if (syncAlert) {
        syncAlert.hidden = false;
        syncAlert.innerHTML = `<span>配置已保存，工作流同步失败：${esc(res.sync_error)}</span> <button type="button" class="btn btn-xs" id="btn-retry-wf-sync">重试同步</button>`;
        $("btn-retry-wf-sync")?.addEventListener("click", () => $("agent-config-form")?.requestSubmit());
      }
    } else {
      toast("执行池与默认模型设置已保存");
    }
    await refresh();
    if (activeView === "runtime") await refreshRuntimePanel(refresh);
  } catch (err) {
    toast(`保存失败：${err.message}`);
  } finally {
    if (btn) btn.disabled = false;
  }
});

$("wish-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("btn-wish-submit");
  if (submit) submit.disabled = true;
  try {
    const result = await api("/vernal-api/wish", {
      method: "POST",
      body: JSON.stringify({
        title: $("wish-title").value,
        content: $("wish-content").value,
      }),
    });
    toast("已保存需求并完成切片，共 " + result.slices + " 段");
    await refresh();
    $("wish-form").hidden = true;
  } catch (err) {
    toast(err.message);
  } finally {
    if (submit) submit.disabled = false;
  }
});

Promise.allSettled([
  import("./pipeline.js").then((m) => m.initPipelineModule?.({ registerViewHooks, refresh, switchView })),
  import("./docs-center.js").then((m) => m.initDocsCenterModule?.({ registerViewHooks, refresh })),
  import("./specifications.js").then((m) => m.initSpecificationsModule?.({ registerViewHooks, refresh })),
  import("./review.js").then((m) => m.initReviewModule?.({ registerViewHooks, refresh, openTaskDrawer })),
  import("./governance.js").then((m) => m.initGovernanceModule?.({ registerViewHooks, refresh })),
]).finally(() => {
  refresh()
    .then(() => {
      lastEventId = state.recent_events?.at(-1)?.event_id || 0;
      timeline.start(state);
      connectSSE();
      switchView(activeView);
    })
    .catch((err) => toast(err.message));
});
