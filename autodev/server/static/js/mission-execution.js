import { $, api, getActiveProjectId } from "./api.js";
import {
  isTerminalRunStatus,
  mergeStreamItems,
  pollIntervalMs,
  renderExecutionStreamHtml,
} from "./execution-stream.js";

let context = null;
let generation = 0;

export function mergeExecutionItems(previous, nodes) {
  return mergeStreamItems(previous, nodes);
}

function streamHosts() {
  return ["v5-mission-stream", "mission-execution"].map((id) => $(id)).filter(Boolean);
}

export function mountMissionExecution(feature, refresh) {
  const project = getActiveProjectId();
  if (!context || context.project !== project || context.feature !== feature) {
    context = {
      project,
      feature,
      refresh,
      runId: "",
      requestedRun: "",
      after: 0,
      items: [],
      expanded: false,
      data: null,
      loading: false,
      nextPollAt: 0,
      generation: ++generation,
    };
  }
  context.refresh = refresh;
  context.nextPollAt = 0;
  render();
}

export function getMissionStreamContext() {
  return context;
}

function buildStreamModel(ctx) {
  const data = ctx?.data;
  if (!data?.selected) {
    return { error: data?.error || "", nodes: [], items: [], runs: [] };
  }
  const run = data.selected;
  return {
    selected: run,
    runId: run.run_id,
    step: run.step,
    role: run.role,
    pool: run.pool,
    executor: run.executor,
    model: run.model,
    round: run.round,
    runStatus: data.run_status,
    timing: data.timing,
    nodes: data.nodes || [],
    items: ctx.items || [],
    runs: data.runs || [],
    error: data.error || "",
    connection: data.connection || "",
  };
}

function render() {
  if (!context) return;
  const hosts = streamHosts();
  if (!hosts.length) return;
  const model = buildStreamModel(context);
  for (const host of hosts) {
    const isPrimary = host.id === "mission-execution";
    const detailsId = isPrimary ? "mission-execution-details" : "v5-mission-execution-details";
    const runSelectId = isPrimary ? "mission-run-select" : "v5-mission-run-select";
    host.innerHTML = renderExecutionStreamHtml(model, {
      detailsId,
      runSelectId,
      expanded: Boolean(context.expanded),
      requestedRun: context.requestedRun || "",
      compact: !isPrimary,
    });
    $(detailsId)?.addEventListener("toggle", (event) => {
      if (context.expanded === event.target.open) return;
      context.expanded = event.target.open;
      render();
    });
    $(runSelectId)?.addEventListener("change", (event) => {
      context.requestedRun = event.target.value;
      context.runId = "";
      context.after = 0;
      context.items = [];
      context.generation = ++generation;
      context.loading = false;
      context.nextPollAt = 0;
      pollMissionExecution();
    });
  }
}

export async function pollMissionExecution() {
  const current = context;
  if (!current || current.loading || current.project !== getActiveProjectId() || !streamHosts().length) return;
  if (Date.now() < (current.nextPollAt || 0)) return;
  const ticket = current.generation;
  const active = () => context === current && ticket === current.generation && current.project === getActiveProjectId();
  current.loading = true;
  try {
    const base = `/vernal-api/missions/${encodeURIComponent(current.feature)}/stream`;
    const query = new URLSearchParams({ after: String(current.after) });
    if (current.requestedRun) query.set("run_id", current.requestedRun);
    if (current.runId) query.set("cursor_run_id", current.runId);
    const data = await api(`${base}?${query}`);
    if (!active()) return;
    const changed = current.runId && current.runId !== data.selected?.run_id;
    const statusChanged = current.data?.run_status !== data.run_status;
    if (changed) current.items = [];
    current.runId = data.selected?.run_id || "";
    current.after = data.after || 0;
    current.items = mergeExecutionItems(current.items, data.nodes || []);
    current.data = data;
    current.nextPollAt =
      Date.now() +
      pollIntervalMs({
        terminal: isTerminalRunStatus(data.run_status),
        hasMore: Boolean(data.has_more),
      });
    render();
    if (changed || statusChanged) await current.refresh?.();
  } catch (error) {
    if (active()) {
      current.data = { ...(current.data || {}), error: error.message, connection: "unavailable" };
      current.nextPollAt = Date.now() + pollIntervalMs({ terminal: false, hasMore: false });
      render();
    }
  } finally {
    if (active()) current.loading = false;
  }
}
