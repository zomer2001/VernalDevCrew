import assert from "node:assert/strict";
import test from "node:test";
import { setActiveProjectId, toast } from "../autodev/server/static/js/api.js";
import {
  DISPLAY_STATES,
  pollIntervalMs,
  renderExecutionStreamHtml,
  resolveDisplayState,
} from "../autodev/server/static/js/execution-stream.js";
import { codepointLength, renderMissions } from "../autodev/server/static/js/missions.js";
import { mergeExecutionItems, pollMissionExecution } from "../autodev/server/static/js/mission-execution.js";

function dom() {
  const elements = new Map();
  function element() {
    return {
      value: "",
      disabled: false,
      events: {},
      dataset: {},
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      addEventListener(name, fn) {
        this.events[name] = fn;
      },
      append() {},
      before(node) {
        elements.set(node.id, node);
      },
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return null;
      },
      set innerHTML(html) {
        this.html = html;
        for (const m of html.matchAll(/id="([^"]+)"/g)) elements.set(m[1], element());
      },
      get innerHTML() {
        return this.html;
      },
    };
  }
  elements.set("docs-center-mount", element());
  elements.set("specifications-mount", element());
  elements.set("toast", element());
  globalThis.CSS = { escape: String };
  globalThis.document = {
    visibilityState: "visible",
    getElementById: (id) => elements.get(id) || null,
    querySelector: (s) => elements.get(s.slice(1)) || null,
    createElement: element,
  };
  return elements;
}

function state(questions = []) {
  return {
    running: false,
    features: [{ feature_id: "f1", sources: { spec: { rev_id: 42, rev_no: 3, content_text: "# 保存回答" } } }],
    missions: [
      {
        feature_id: "f1",
        revision: 2,
        spec_rev_id: 42,
        spec_rev_no: 3,
        brief: "保存回答 <script>bad()</script>",
        state: questions.length ? "WAITING_ANSWERS" : "NEEDS_ASSESSMENT",
        display_state: "WAITING_DECISION",
        questions,
        prerequisites: [],
      },
    ],
  };
}

test("planning stream merges pages without duplicates and keeps event ordering", () => {
  const before = [
    { id: "a", sequence: 1, status: "in_progress" },
    { id: "b", sequence: 2 },
  ];
  const result = mergeExecutionItems(before, [
    {
      items: [
        { id: "a", sequence: 1, status: "completed" },
        { id: "c", sequence: 3 },
      ],
    },
  ]);
  assert.deepEqual(
    result.map((x) => x.id),
    ["a", "b", "c"]
  );
  assert.equal(result[0].status, "completed");
});

test("planning stream escapes logs and discards a response after switching projects", async () => {
  const el = dom();
  setActiveProjectId("stream-a");
  renderMissions(state(), async () => {});
  let resolve;
  globalThis.fetch = () =>
    new Promise((r) => {
      resolve = r;
    });
  const pending = pollMissionExecution();
  setActiveProjectId("stream-b");
  renderMissions(state(), async () => {});
  resolve({ ok: true, json: async () => ({ selected: { run_id: "old" }, nodes: [], runs: [] }) });
  await pending;
  assert.doesNotMatch(el.get("mission-execution").innerHTML, /old/);
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      selected: { run_id: "new", role: "director", executor: "codex", model: "sol", step: "tasks" },
      runs: [],
      run_status: "running",
      after: 1,
      nodes: [
        {
          id: "draft",
          title: "起草方案",
          status: "running",
          rework_count: 1,
          items: [{ id: "e1", sequence: 1, kind: "tool", title: "<script>bad</script>", body: "<img src=x>", status: "in_progress" }],
        },
      ],
    }),
  });
  await pollMissionExecution();
  const html = el.get("mission-execution").innerHTML;
  assert.match(html, /拆解实施任务/);
  assert.match(html, /返工第 1 轮/);
  assert.match(html, /运行耗时/);
  assert.match(html, /最近活动/);
  assert.match(html, /执行服务已同步/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<img|<script>/);
});

test("bounded rework shows its concrete findings and has no blind retry button", () => {
  const el = dom();
  setActiveProjectId("repair-ui");
  const data = state();
  data.missions[0].state = "REWORK_STOPPED";
  data.missions[0].display_state = "REWORK_EXHAUSTED";
  data.missions[0].failure_category = "ARTIFACT_DEFECT";
  data.missions[0].repair = { round: 2, findings: [{ message: "缺少第二次测试", repair_target: "tasks" }] };
  renderMissions(data, async () => {});
  const html = el.get("missions-mount").innerHTML;
  assert.match(html, /自动修正已暂停/);
  assert.match(html, /缺少第二次测试/);
  assert.match(html, /已自动修正 2 轮/);
  assert.doesNotMatch(html, /id="mission-continue"/);
  assert.doesNotMatch(html, /id="mission-retry-failed"/);
});

test("EXECUTION_FAILED renders failure category and posts explicit retry_failed=true", async () => {
  const el = dom();
  setActiveProjectId("fail-retry");
  const data = state();
  data.missions[0].state = "REVIEW_BLOCKED";
  data.missions[0].display_state = "EXECUTION_FAILED";
  data.missions[0].failure_category = "TRANSIENT_TECH_ERROR";
  data.missions[0].last_error = "上游连接超时";
  let refreshed = 0;
  renderMissions(data, async () => {
    refreshed++;
  });
  const html = el.get("missions-mount").innerHTML;
  assert.match(html, /执行故障/);
  assert.match(html, /临时技术故障/);
  assert.match(html, /id="mission-retry-failed"/);
  assert.doesNotMatch(html, /id="mission-continue"/);

  let posted = null;
  globalThis.fetch = async (url, opts) => {
    posted = { url, body: JSON.parse(opts.body) };
    return { ok: true, json: async () => ({ started: true, preflight: { ready: true, checks: [] } }) };
  };
  const btn = el.get("mission-retry-failed");
  await btn.events.click({ currentTarget: btn });
  assert.equal(posted.url, "/vernal-api/missions/f1/continue");
  assert.deepEqual(posted.body, { expected_revision: 2, retry_failed: true });
  assert.equal(refreshed, 1);
});

test("clarification UI renders 2-col clickable option cards with no implicit answer and collapsed supplement", async () => {
  const el = dom();
  setActiveProjectId("project-a");
  const data = state([
    { clarify_id: 7, severity: "BLOCKING", status: "OPEN", question: "是否保留 <img src=x>", options: ["是", "否"], rationale: "涉及数据承诺" },
  ]);
  let refreshed = 0;
  renderMissions(data, async () => {
    refreshed++;
  });
  const html = el.get("missions-mount").innerHTML;
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /class="vq-option-grid"/);
  assert.match(html, /id="mission-answer-7" data-question="7" value=""/);
  assert.doesNotMatch(html, /aria-checked="true"/);
  assert.match(html, /<details class="vq-supplement-toggle" >[\s\S]*?<summary>\+ 补充说明<\/summary>/);
  assert.equal((html.match(/btn btn-primary/g) || []).length, 1);
  el.get("mission-answer-7").value = "否";
  el.get("mission-supplement-7").value = "只保留当前会话";
  let submitted;
  globalThis.fetch = async (url, opts) => {
    submitted = { url, opts, body: JSON.parse(opts.body) };
    return { ok: true, json: async () => ({ saved: true, started: false, spec_rev_id: 43, diff: "+ 确认：否 <script>bad()</script>" }) };
  };
  const button = el.get("mission-answers");
  await button.events.click({ currentTarget: button });
  assert.equal(submitted.opts.headers["X-Vernal-Project"], "project-a");
  assert.equal(submitted.body.expected_rev_id, 42);
  assert.deepEqual(submitted.body.answers, [{ clarify_id: 7, answer: "否", supplement: "只保留当前会话" }]);
  assert.equal(refreshed, 1);
  assert.match(el.get("mission-answer-revision").innerHTML, /回答已保存，以下为本次变更/);
  assert.doesNotMatch(el.get("mission-answer-revision").innerHTML, /<script>/);
});

test("zero unresolved questions leads directly to continuation with automatic preflight and project isolation", async () => {
  const el = dom();
  setActiveProjectId("project-b");
  renderMissions(state(), async () => {});
  const html = el.get("missions-mount").innerHTML;
  assert.doesNotMatch(html, /id="mission-answers"/);
  assert.doesNotMatch(html, /id="mission-preflight"/);
  assert.doesNotMatch(html, /id="mission-intent"/);
  assert.match(html, /id="mission-continue"/);
  let resolve;
  globalThis.fetch = async () =>
    new Promise((r) => {
      resolve = r;
    });
  const btn = el.get("mission-continue");
  const pending = btn.events.click({ currentTarget: btn });
  setActiveProjectId("project-c");
  renderMissions({ missions: [], features: [] }, async () => {});
  resolve({
    ok: true,
    json: async () => ({
      started: false,
      preflight: { ready: false, checks: [{ ok: false, message: "旧项目错误" }], verification: "旧记录" },
    }),
  });
  await pending;
  assert.doesNotMatch(el.get("missions-mount").innerHTML, /旧项目错误/);
  assert.ok(!el.get("mission-checks").innerHTML?.includes("旧项目错误"));
});

test("low risk defaults are collapsed and do not render a blocking question button", () => {
  const el = dom();
  setActiveProjectId("project-d");
  const data = state([
    {
      clarify_id: 8,
      severity: "DEFAULTED",
      status: "AUTO_DEFAULTED",
      question: "分页大小",
      options: ["20", "50"],
      answer: "20",
      default_option: "20",
      rationale: "使用现有页面默认值",
    },
  ]);
  data.missions[0].state = "WAITING_APPROVAL";
  renderMissions(data, async () => {});
  const html = el.get("missions-mount").innerHTML;
  assert.match(html, /<details class="v5-well-details"><summary>已采用 1 项低风险默认值/);
  assert.doesNotMatch(html, /id="mission-answers"/);
  assert.match(html, /前往工作台审批规格/);
});

test("empty answers stay editable and retry succeeds after the browser clears currentTarget", async () => {
  const el = dom();
  setActiveProjectId("retry-project");
  renderMissions(
    state([{ clarify_id: 9, severity: "BLOCKING", status: "OPEN", question: "保存多久？", options: ["主动删除前"], rationale: "范围确认" }]),
    async () => {}
  );
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return { ok: true, json: async () => ({ saved: true, spec_rev_id: 43, diff: "saved" }) };
  };
  const btn = el.get("mission-answers");
  const click = () => {
    const event = { currentTarget: btn };
    const pending = btn.events.click(event);
    event.currentTarget = null;
    return pending;
  };
  await click();
  assert.equal(calls, 0);
  assert.equal(btn.disabled, false);
  assert.equal(el.get("toast").textContent, "请先回答：保存多久？");
  clearTimeout(toast._t);
  el.get("mission-answer-9").value = "主动删除前";
  el.get("mission-supplement-9").value = "保留原文";
  await click();
  assert.equal(calls, 1);
  assert.equal(btn.disabled, false);
  assert.match(el.get("mission-answer-revision").innerHTML, /回答已保存，以下为本次变更/);
});

test("continue restores button after failure or auto-preflight block and prevents concurrent clicks", async () => {
  const el = dom();
  setActiveProjectId("continue-retry");
  renderMissions(state(), async () => {});
  const btn = el.get("mission-continue");
  for (const ok of [false, true]) {
    let resolve;
    let calls = 0;
    globalThis.fetch = () => {
      calls++;
      return new Promise((r) => {
        resolve = r;
      });
    };
    const event = { currentTarget: btn };
    const pending = btn.events.click(event);
    event.currentTarget = null;
    assert.equal(btn.disabled, true);
    await btn.events.click({ currentTarget: btn });
    assert.equal(calls, 1);
    resolve({
      ok,
      status: ok ? 200 : 503,
      json: async () =>
        ok
          ? { started: false, preflight: { ready: false, checks: [{ ok: false, message: "Runner 离线" }], verification: "自动核验" } }
          : { detail: "执行服务暂时不可达" },
    });
    await pending;
    assert.equal(btn.disabled, false);
    if (ok) assert.match(el.get("mission-checks").innerHTML, /Runner 离线/);
    clearTimeout(toast._t);
  }
});

test("R4 quality review panel separates current and historical findings independently of last_step", () => {
  const el = dom();
  setActiveProjectId("qr-proj");
  const data = state();
  data.missions[0].state = "WAITING_APPROVAL";
  data.missions[0].quality_review = {
    feature_id: "f1",
    status: "CURRENT",
    is_current: true,
    is_stale: false,
    metadata_present: true,
    checklist_rev_id: 5,
    checklist_rev_no: 2,
    counts: { CRITICAL: 0, WARNING: 2, INFO: 0, total: 2 },
    findings: [
      { id: "CHK-5-01", severity: "WARNING", category: "feedback", target: "REQ-001", message: "保存反馈不明确 <img src=x>" },
      { id: "CHK-5-02", severity: "WARNING", category: "nfr", target: "NFR-001", message: "兼容要求未登记到规格" },
    ],
    next_action: "存在 2 项提醒，后续技术方案与一致性检查将逐条落实处理",
    history: [
      {
        rev_id: 2,
        rev_no: 1,
        counts: { CRITICAL: 1, WARNING: 0, INFO: 0, total: 1 },
        findings: [{ id: "CHK-2-01", severity: "CRITICAL", category: "scope", target: "REQ-001", message: "历史严重问题" }],
      },
    ],
  };
  data.features[0].last_step = { step: "plan", findings: [] };
  renderMissions(data, async () => {});
  const html = el.get("missions-mount").innerHTML;
  assert.match(html, /id="mission-quality-review"/);
  assert.match(html, /质量检查结果 · 第 2 版 · 严重 0 \/ 提醒 2 \/ 信息 0/);
  assert.match(html, /CHK-5-01/);
  assert.match(html, /CHK-5-02/);
  assert.doesNotMatch(html, /<img src=x>/);
  assert.match(html, /历史检查记录（1 版）/);
  assert.match(html, /CHK-2-01/);
});

test("R7 config alignment renders explicit mismatch reason and posts explicit conversion", async () => {
  const el = dom();
  setActiveProjectId("r7-proj");
  const data = state();
  data.missions[0].state = "WAITING_APPROVAL";
  data.missions[0].route = {
    source_origin: "greenfield",
    clarity_level: "READY_LITE",
    process_template: "quick-prototype",
    available_preset: "vernal-lite",
  };
  data.missions[0].assessment = { risk: "low", rationale: "范围清晰" };
  data.missions[0].config_alignment = {
    aligned: false,
    recommended_preset: "vernal-lite",
    recommended_process: "quick-prototype",
    actual_preset: "vernal-core",
    actual_process: "standard",
    mismatch_reason: "初次评估存在待确认问题时已锁定 vernal-core/standard；回答后推荐 vernal-lite/quick-prototype。",
    can_convert_to_recommended: true,
  };
  let refreshed = 0;
  renderMissions(data, async () => {
    refreshed++;
  });
  const html = el.get("missions-mount").innerHTML;
  assert.match(html, /id="mission-config-alignment"/);
  assert.match(html, /id="mission-convert-profile"/);
  let posted = null;
  globalThis.fetch = async (url, opts) => {
    posted = { url, body: JSON.parse(opts.body) };
    return { ok: true, json: async () => ({ conversion: {} }) };
  };
  const btn = el.get("mission-convert-profile");
  await btn.events.click({ currentTarget: btn });
  assert.equal(posted.url, "/vernal-api/missions/f1/convert-profile");
  assert.equal(posted.body.target_preset, "vernal-lite");
  assert.equal(posted.body.target_process, "quick-prototype");
  assert.equal(posted.body.expected_revision, 2);
  assert.equal(refreshed, 1);
});

test("R5 A09 Unicode codepoint length aligns JS and Python on emoji boundaries", async () => {
  const el = dom();
  setActiveProjectId("r5-emoji");
  const emoji5001 = "😀".repeat(5001);
  assert.equal(emoji5001.length, 10002);
  assert.equal(codepointLength(emoji5001), 5001);
  const emoji10001 = "😀".repeat(10001);
  assert.equal(codepointLength(emoji10001), 10001);

  const data = state([{ clarify_id: 15, severity: "BLOCKING", status: "OPEN", question: "补充边界？", options: ["保留"], rationale: "A09" }]);
  renderMissions(data, async () => {});
  let submitted = null;
  globalThis.fetch = async (url, opts) => {
    submitted = JSON.parse(opts.body);
    return { ok: true, json: async () => ({ saved: true, spec_rev_id: 43, diff: "+ ok" }) };
  };
  el.get("mission-answer-15").value = "保留";
  el.get("mission-supplement-15").value = emoji5001;
  const btn = el.get("mission-answers");
  await btn.events.click({ currentTarget: btn });
  assert.ok(submitted && submitted.answers[0].supplement === emoji5001);

  submitted = null;
  el.get("mission-supplement-15").value = emoji10001;
  await btn.events.click({ currentTarget: btn });
  assert.equal(submitted, null);
  assert.equal(el.get("toast").textContent, "回答和补充说明各不能超过 10000 字");
  clearTimeout(toast._t);
});

test("execution-stream separates elapsed time, last activity age, connection status and throttles hidden tabs", () => {
  assert.equal(pollIntervalMs({ terminal: false, hasMore: false, hidden: false }), 4000);
  assert.equal(pollIntervalMs({ terminal: false, hasMore: false, hidden: true }), 20000);
  assert.equal(pollIntervalMs({ terminal: true, hasMore: false, hidden: false }), 15000);
  assert.equal(pollIntervalMs({ terminal: true, hasMore: false, hidden: true }), 45000);

  for (const key of ["RUNNING", "REWORKING", "WAITING_DECISION", "REWORK_EXHAUSTED", "EXECUTION_FAILED"]) {
    const res = resolveDisplayState({ display_state: key, state: "RUNNING" });
    assert.equal(res.key, key);
    assert.equal(res.label, DISPLAY_STATES[key].label);
  }

  const now = Date.parse("2026-11-28T10:02:00Z");
  const html = renderExecutionStreamHtml(
    {
      selected: { run_id: "r1" },
      step: "std_spec",
      role: "architect",
      pool: "public_docker",
      executor: "dsh",
      model: "deepseek-chat",
      runStatus: "running",
      timing: { wallMs: 95000 },
      nodes: [
        { id: "prepare", title: "环境准备", status: "succeeded", items: [] },
        { id: "draft", title: "起草规格", status: "running", rework_count: 2, items: [] },
      ],
      items: [
        { id: "s1", sequence: 1, kind: "system", title: "sandbox", body: "ready", timestamp: "2026-11-28T10:00:30Z" },
        { id: "m1", sequence: 2, kind: "message", title: "分析需求", body: "条目 1", timestamp: "2026-11-28T10:00:40Z" },
        { id: "m2", sequence: 3, kind: "tool", title: "校验格式", body: "check", status: "completed", timestamp: "2026-11-28T10:01:00Z" },
        { id: "m3", sequence: 4, kind: "message", title: "写入规格", body: "条目 3", timestamp: "2026-11-28T10:01:20Z" },
        { id: "m4", sequence: 5, kind: "message", title: "完成草稿", body: "条目 4", timestamp: "2026-11-28T10:01:45Z" },
      ],
    },
    { nowMs: now }
  );

  assert.match(html, /规格起草与质量检查/);
  assert.match(html, /返工第 2 轮/);
  assert.match(html, /已用 1 分 35 秒/);
  assert.match(html, /最近活动在 15 秒前/);
  assert.match(html, /执行服务已同步/);
  // Default view shows last 3 non-system items only
  assert.doesNotMatch(html, /条目 1/);
  assert.match(html, /条目 4/);
  assert.match(html, /查看完整执行记录与平台日志（5 条）/);
});
