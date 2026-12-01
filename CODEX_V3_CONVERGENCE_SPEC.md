# Vernal V3 后端架构收敛工程任务书（供 Codex 执行）

文档定位：本任务书对应 [ROADMAP_V2.md](ROADMAP_V2.md) 第 7.1 节的后端架构收敛路线，将收敛目标拆解为三个顺序执行的开工批次（批次 A、批次 B、批次 C），为每批明确数据契约、原生工作流定义、文件改动与删除白名单以及验收口径。第 7.2 节前端工作台第二版重构由另一条独立工作流承担，不在本任务书修改范围内。

代码基线说明：本任务书引用的现有模块（含 `autodev/speckit/repair.py`、`autodev/speckit/execution.py`、`autodev/speckit/validate_output.cjs`、`autodev/loopforge/completion.py` 及 `/vernal-api/missions/{feature}/stream`）以已完成 P2 修复的分支基线（`workspaces/p2-remediation-impl`，分支 `codex/p2-review-fixes-20261126`，提交 `56c4603`）为准。开工前须先核实工作分支是否已包含上述 P2 提交；不得丢失 P2 已有修复（R1–R7）与回归测试。

---

## 0. 全局工程红线与反膨胀约束

1. 绝不修改 LoopForge 0.4.0 上游源码及 MySQL 表结构。所有编排与校验均通过 LoopForge 0.4.0 公开 REST API、Workflow JSON 资产与原生节点脚本完成。
2. SQLite 迁移必须保持 100% 幂等与向后兼容。新增表使用 `CREATE TABLE IF NOT EXISTS`，新增列先检查 `PRAGMA table_info` 再执行 `ALTER TABLE`；旧工作区 `.autodev/state.db` 与 `.vernal-platform.db` 启动不得报错。
3. 双运行时校验脚本严格等价。所有内嵌进 LoopForge `script` 节点的校验逻辑均通过 `autodev/loopforge/bootstrap.py` 的 `_dual_shell_script` 执行，必须同步维护 `autodev/speckit/validate_output.py`（Python 3 标准库，零外部依赖）与 `autodev/speckit/validate_output.cjs`（Node.js 标准库，零外部依赖），并使用同一组测试夹具验证两者输出一致。
4. 反过度设计约束（减法红线）：
   - 禁止在 Vernal 外层新增新的规划状态机、外层返工循环、独立完成账本或基于错误字符串的启发式补丁。
   - 禁止新增任务书清单之外的配置项、环境变量或前端开关。
   - 每一批必须执行该批次列明的强制删除清单，并在交付记录中给出 `git diff --stat` 净增删统计。
5. 禁止猜测 LoopForge 0.4.0 上游字段或运行期环境变量。涉及原生节点环境变量与共享工作目录行为，必须先完成对应批次的本地实证核验再编码。
6. 前端隔离边界：本任务书严禁修改 `autodev/server/static/` 下的视觉布局、CSS 与前端页面逻辑（除非批次 C 对外状态枚举需要保持旧接口字段向后兼容）。
7. 版本控制与交付纪律：每批完成后暂停，保留工作区改动供独立审查，不擅自执行 `git commit` 或 `git push`。
8. 分层验收口径：批次 A 在沙箱内以全量单元测试、Python/Node 双运行时校验一致性测试与 Workflow 契约测试为完整验收标准，不要求访问本机 LoopForge 或 Docker 守护进程。批次 B 与批次 C 在沙箱内完成全部自动化测试后，再于具备本机 LoopForge 与 Docker 权限的环境中补做真实端到端实跑验收。

---

## 1. 批次 A：数据模型归一化 + 前置确定性准备 + 原生统一编译校验

目标：从数据结构与原生工作流节点切入，消除同包字段冗余抄写问题、消除原生校验通过但外层编译崩溃的断层、消除规划智能体自跑环境还原命令的无效消耗。

### 1.0 上游机制核验结论（已静态核实，直接采用路径 A2，无需再跑实时探针）

通过核查本机 Runner 二进制（[deploy/loopforge/bin/agentflow-runner](deploy/loopforge/bin/agentflow-runner)）与仓库现有代码（[autodev/harnesses/link_node.py](autodev/harnesses/link_node.py) 第 40 行、[autodev/context_bundle.py](autodev/context_bundle.py) 第 120 行、[autodev/native_review_context.py](autodev/native_review_context.py) 第 54 行），已确认以下三项事实：

1. LoopForge 0.4.0 `script` 节点与 `agent` 节点共享同一运行工作目录（`$AGENTFLOW_WORKSPACE` / 当前工作目录），现有 `capture_base → implement → package → review` 与 `draft → validate` 均依赖该共享目录交接文件。
2. `agentflow-runner` 注入的环境变量包含 `AGENTFLOW_RUN_ID`、`AGENTFLOW_NODE_ID`、`AGENTFLOW_WORKSPACE`、`AGENTFLOW_EXECUTION_SCOPE`，不包含 `AGENTFLOW_ISSUE_ID`。
3. LoopForge 0.4.0 `script` 节点不支持动态模板变量替换（见 `link_node.py` 第 40 行）。

据此，批次 A 直接固定采用路径 A2（无需访问本机 LoopForge 或 Docker 即可直接开工）：
- 在 `autodev/loopforge/bootstrap.py` 中将 `build_plan_workflow` 升级为 `prepare (script) → draft (agent) → validate (script, rejectTo=draft, onFailure="reject", maxReworks=2)` 三节点结构；默认 `prepare` 脚本执行工作目录可写检查与基础自检（不依赖外部包即可通过，兼容小型内联提示词场景）。
- 当 `autodev/harnesses/loopforge_harness.py` 生成外部化上下文包（`plan-{stage_key}.json`）时，参考 `_effort_workflow` 的有界复用机制，按 `(project_id, role, stage_key, effort)` 固定 Workflow ID 更新 `prepare` 节点脚本（内嵌 `build_restore_command` 与 `PLAN_PROMPT.md`/`.vernal-schema.json` 非空校验），在 `self._assets_lock` 下幂等 `put_workflow` + `publish_workflow`。Workflow 数量严格受限于固定 `stage_key` 集合，禁止按单次运行 ID 无限新建 Workflow。
- 同时在对应 `_build_issue_description` 中移除要求模型手跑 `restore_cmd` 的命令行指引，模型直接读取当前目录已准备就绪的 `PLAN_PROMPT.md` 与 `.vernal-schema.json`。

### 1.1 归一化工作包数据契约（`autodev/models.py`）

在 `autodev/models.py` 新增严格模型（继承 `_Strict`，确保 `strict_json_schema` 输出 `additionalProperties: false` 与全字段 `required`）：

```python
class WorkPackageStep(_Strict):
    task_key: str               # 正则 ^T[0-9]{3,}$
    title: str                  # 非空，<= 120 字符
    description: str            # 非空，具体实施步骤说明
    requirement_ids: list[str]  # 非空，引用 REQ-xxx 或 NFR-xxx
    depends_on: list[str] = []  # 可引用同包或跨包 task_key
    verify_cmds: list[str] = [] # 单步可选补充验证命令


class WorkPackageDraft(_Strict):
    package_key: str                  # 正则 ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$
    milestone_id: str = "M1"          # 正则 ^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$
    squad: str = "core"               # 正则 ^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$
    module: str                       # 正则 ^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$
    role: TaskRole = "coder"
    title: str                        # 工作包级标题，非空
    acceptance_criteria: list[str]    # 非空，全包仅在此保存一次
    allowed_paths: list[str]          # 非空，精确相对路径，禁止通配符
    verify_cmds: list[str]            # 非空，可执行命令列表
    depends_on_packages: list[str] = []  # 工作包级显式依赖，引用 package_key
    steps: list[WorkPackageStep]      # 至少 1 项
```

`SpecStepResult` 契约扩展：
- 保留 `step`、`content`、`clarifications`、`findings`、`handoff_brief` 五个现有字段。
- 新增 `work_packages: list[WorkPackageDraft] = []`。
- 当 `step == "tasks"` 时：
  - `work_packages` 必须为非空数组，作为机器读写与编译的唯一权威数据源；
  - `content` 允许为空字符串（不再要求模型手写 Markdown 勾选列表与内嵌 `vernal-task` 围栏块）；校验通过后由平台确定性渲染生成展示用 `specs/{feature_id}/tasks.md`；
  - 结构化真源同步持久化至 `specs/{feature_id}/tasks.json`（JSON 规范化落盘，纳入版本指纹校验），`tasks.md` 为其只读渲染投影。

旧版只读兼容约束：
- `autodev/speckit/parser.py` 保留 `parse_tasks` 对旧版 `tasks.md`（内含 `vernal-task` 围栏块）的只读解析，并新增 `legacy_drafts_to_packages(drafts: list[SpecTaskDraft]) -> list[WorkPackageDraft]` 适配函数与 `render_work_packages_markdown(packages: list[WorkPackageDraft]) -> str` 确定性渲染函数（顶部标注 `<!-- vernal-tasks-schema: v2 -->`）。
- 仅当 `specs/{feature_id}/tasks.json` 不存在时，才回退解析旧版 `tasks.md`；一旦新版生成，禁止再要求模型输出重复字段的微任务数组。

### 1.2 将编译校验前移至原生 `validate` 脚本节点

在 `autodev/speckit/adapter.py` 生成 `.vernal-schema.json` 时，为 `step == "tasks"`（及批次 B 的轻量一步规划）注入以下只读基准字段：

| Schema 扩展字段 | 类型 | 来源与用途 |
|---|---|---|
| `x-vernal-req-ids` | `list[str]` | 当前已批准规格的全部 `REQ-*` / `NFR-*` 编号 |
| `x-vernal-p0-req-ids` | `list[str]` | 当前已批准规格的全部 P0 需求编号 |
| `x-vernal-protected-paths` | `list[str]` | `engine.settings.protected_paths` 受保护路径前缀 |
| `x-vernal-existing-paths` | `list[str]` | 当前项目未完结任务已占用的 `allowed_paths` |
| `x-vernal-single-milestone` | `bool` | 是否限制单次发布仅包含同一里程碑（当前 P1 为 `true`） |
| `x-vernal-tasks-json-path` | `str` | 结构化真源相对路径，如 `specs/{feature_id}/tasks.json` |

同步升级 `autodev/speckit/validate_output.py` 与 `autodev/speckit/validate_output.cjs`，对 `work_packages` 执行完整确定性编译校验：

1. 标识符校验：`package_key` 全局唯一且匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`；所有 `steps[].task_key` 跨包全局唯一且匹配 `^T[0-9]{3,}$`；`milestone_id`、`squad`、`module` 匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$`。
2. 需求覆盖校验：每个步骤的 `requirement_ids` 非空且均属于 `x-vernal-req-ids`；全部步骤引用的需求并集完整覆盖 `x-vernal-p0-req-ids`。
3. 路径边界校验：`allowed_paths` 非空，每条路径不得为绝对路径、不得包含通配符（`*`、`?`、`[`、`]`）、不得包含 `..`/`.`/`.` 开头保留目录（`.git`、`.autodev`、`.specify`、`specs`）、不得与 `docs/SRS.md`/`docs/CONSTITUTION.md`/`docs/ARCHITECTURE.md` 重叠；当 `role != "contract"` 时不得与 `x-vernal-protected-paths` 重叠；不同工作包之间 `allowed_paths` 互不重叠；且不与 `x-vernal-existing-paths` 重叠。
4. 命令与验收校验：每个工作包 `acceptance_criteria` 与 `verify_cmds` 非空；`verify_cmds` 及各步骤 `verify_cmds` 均非空字符串且满足基础词法配对校验（无未闭合引号）。
5. 依赖拓扑校验：步骤 `depends_on` 引用的 `task_key` 全部存在且无环；工作包级依赖（显式 `depends_on_packages` 加上跨包步骤推导依赖）引用的 `package_key` 全部存在且无环。
6. 里程碑边界校验：当 `x-vernal-single-milestone` 为 `true` 时，所有工作包 `milestone_id` 相同。
7. 确定性落盘：全部通过后，将 `work_packages` 写入 `x-vernal-tasks-json-path`，并渲染写入 `x-vernal-artifact-path`（`tasks.md`）与 `vernal-result.json`。
8. 失败处置：任意规则失败时，向 `stderr` 输出逐条中文错误说明（标明具体 `package_key`/`task_key` 与缺失需求或冲突路径）并以退出码 `1` 退出，由 LoopForge 原生节点 `onFailure: "reject"`、`rejectTo: "draft"`、`maxReworks: 2` 直接打回起草节点修正。

### 1.3 原生规划 Workflow 接入前置 `prepare` 节点

升级 `autodev/loopforge/bootstrap.py` 的 `build_plan_workflow` 为三节点结构：

```json
{
  "nodes": [
    {
      "id": "prepare",
      "name": "准备只读规划上下文与契约",
      "type": "script",
      "metricStage": "clarification",
      "scriptLanguage": "shell",
      "script": "<按 1.0 核验结果确定的双运行时还原与目录自检脚本>",
      "maxAttempts": 1,
      "position": {"x": 80, "y": 140}
    },
    {
      "id": "draft",
      "name": "规划角色起草结构化产物",
      "type": "agent",
      "metricStage": "development",
      "agentId": "<planner_id>",
      "maxAttempts": 2,
      "position": {"x": 360, "y": 140}
    },
    {
      "id": "validate",
      "name": "校验结构化产物与工作包编译规则",
      "type": "script",
      "metricStage": "testing",
      "scriptLanguage": "shell",
      "script": "<VALIDATE_PLAN_JSON_SHELL_SCRIPT>",
      "rejectTo": "draft",
      "onFailure": "reject",
      "maxAttempts": 1,
      "maxReworks": 2,
      "artifactOutputs": [
        {
          "name": "vernal-result.json",
          "path": "vernal-result.json",
          "mediaType": "application/json",
          "required": true
        }
      ],
      "position": {"x": 640, "y": 140}
    }
  ],
  "edges": [
    {"id": "e0", "source": "prepare", "target": "draft", "when": "success"},
    {"id": "e1", "source": "draft", "target": "validate", "when": "success"}
  ]
}
```

同步修改 `autodev/harnesses/loopforge_harness.py`：
- 当派发的规划 Workflow 包含 `prepare` 节点时，`_build_issue_description` 不再向模型下发 `restore_cmd` 命令行，仅指示模型直接读取当前目录已准备完毕的 `PLAN_PROMPT.md` 与 `.vernal-schema.json` 并产出 `vernal-result.json`。
- `prepare` 节点在还原后必须验证 `PLAN_PROMPT.md` 与 `.vernal-schema.json` 均存在且非空；缺失或还原失败时输出明确环境故障信息并以非零退出码终止 Run，不进入 `draft` 节点。

### 1.4 批次 A 文件改动清单与强制删除项

允许修改的文件：
- `autodev/models.py`
- `autodev/speckit/parser.py`
- `autodev/speckit/paths.py`（如需支持 `tasks.json` 安全路径校验）
- `autodev/speckit/compiler.py`
- `autodev/speckit/adapter.py`
- `autodev/speckit/service.py`
- `autodev/speckit/validate_output.py`
- `autodev/speckit/validate_output.cjs`
- `autodev/loopforge/bootstrap.py`
- `autodev/harnesses/loopforge_harness.py`
- `autodev/assets/speckit/presets/vernal-core.json`、`autodev/assets/speckit/presets/vernal-lite.json`、`autodev/assets/speckit/manifest.json`（更新任务输出格式指引）
- `tests/` 下对应测试文件

强制删除或移除的冗余逻辑：
- 移除 `autodev/speckit/compiler.py`（原第 140–150 行）中对同包微任务逐项比对 `milestone_id`/`squad`/`module`/`role`/`acceptance_criteria` 数组相等的脆弱校验逻辑（旧版兼容路径在 `legacy_drafts_to_packages` 内单点处理）。
- 移除新三节点规划 Workflow 提示词中要求模型自行执行 `restore_cmd` 的指令文本。

禁止触碰的文件：
- `autodev/server/static/*`（全部前端文件）
- `autodev/scheduler.py`
- `autodev/loopforge/completion.py`
- `deploy/loopforge/*`

### 1.5 批次 A 验收命令与通过标准

1. 新增跨运行时一致性测试（如 `tests/test_work_package_contract.py`）：对同一组测试用例（合法多步单包、合法多包依赖、P0 未覆盖、跨包路径重叠、受保护路径越界、步骤循环依赖、非法命令引号）分别调用 `python3 validate_output.py` 与 `node validate_output.cjs`，断言两者的退出码与拒绝分支 100% 一致。
2. 新增向后兼容测试：验证仅含旧版 `tasks.md`（内嵌 `vernal-task` JSON 块）的旧工作区仍可正常通过 `compile_tasks`。
3. 新增三节点规划 Workflow 契约测试：验证 `build_plan_workflow` 包含 `prepare → draft → validate` 且 `validate` 的 `rejectTo == "draft"`、`onFailure == "reject"`、`maxReworks == 2`。
4. 全量测试通过：
   ```bash
   .venv/bin/pytest -q tests/test_work_package_contract.py tests/test_speckit.py tests/test_speckit_step_output.py tests/test_missions.py tests/test_loopforge_harness.py tests/test_p2_review_fixes.py
   .venv/bin/pytest -q
   ```

---

## 2. 批次 B：轻量双 Run 通道收敛与外层串行循环减法

前置条件：批次 A 已完成并通过独立审查。

目标：将低风险局部任务（`READY_LITE`）从 6 次串行规划 Run 加多次人工审批收敛为 2 条原生组合 Workflow（规划 Run 1 + 交付 Run 2）加 2 次人工确认（规划定稿确认 + 交付签字），并移除该通道对外层多步规划循环、外层返工循环与外层多任务调度器的依赖。

### 2.1 轻量规划 Run 1（`build_lite_plan_workflow`）

在 `autodev/loopforge/bootstrap.py` 新增轻量规划组合 Workflow（ID：`{project_id}-vernal-lite-plan-sop`）：
- 节点拓扑：`prepare (script) → draft_lite_bundle (agent, director 角色) → validate_lite_bundle (script, rejectTo=draft_lite_bundle, onFailure="reject", maxReworks=2)`。
- 复用批次 A 的 `prepare` 与 `validate_output`（扩展支持 `x-vernal-step == "lite_bundle"`），一次原生 Run 内完成需求判断、规格起草、轻量方案、1–2 个工作包拆分与编译前校验闭环。

在 `autodev/models.py` 定义 `LitePlanBundle(_Strict)`：

```python
class LitePlanBundle(_Strict):
    mode: Literal["NEEDS_CLARIFICATION", "READY_FOR_APPROVAL", "ESCALATE_STANDARD"]
    risk: Literal["low", "medium", "high"]
    rationale: str                        # 非空，说明风险判断与路径选择依据
    clarifications: list[ClarificationItem] = []  # mode==NEEDS_CLARIFICATION 时 1..3 题，其余为空
    prerequisites: list[Prerequisite] = []
    experience_items: list[ExperienceItem] = []
    spec_markdown: str = ""               # mode==READY_FOR_APPROVAL 时必填且通过 parse_spec 校验
    plan_markdown: str = ""               # mode==READY_FOR_APPROVAL 时必填，含四项必选章节
    work_packages: list[WorkPackageDraft] = []    # mode==READY_FOR_APPROVAL 时 1..2 个，通过编译校验
    handoff_brief: HandoffBrief
```

`validate_lite_bundle` 节点确定性校验规则（Python 与 Node.js 双版本同步）：
1. 若 `mode == "NEEDS_CLARIFICATION"`：`clarifications` 必须含 1 至 3 条 `BLOCKING` 问题；`work_packages` 为空；允许跳过规格和方案正文校验。
2. 若 `mode == "ESCALATE_STANDARD"`：`risk` 必须为 `medium` 或 `high`（或说明超出轻量边界）；退出并通知 Vernal 转入标准通道，不强行压缩。
3. 若 `mode == "READY_FOR_APPROVAL"`：
   - `risk` 必须为 `low`，`clarifications` 必须为空；
   - `spec_markdown` 必须满足 `parse_spec` 的全部格式与需求条目规则，并从中直接提取 `REQ-*`/`NFR-*` 与 P0 列表作为本步工作包覆盖校验的输入；
   - `plan_markdown` 必须包含非空的 `需求映射`、`接口与数据`、`实施边界`、`验证` 四个章节；
   - `work_packages` 长度为 1 至 2，且通过批次 A 全部工作包编译校验（标识符、P0 覆盖、路径边界、命令合法、依赖无环）。

Vernal 接收与一次确认冻结规则：
- Run 1 正常结束返回 `mode == "READY_FOR_APPROVAL"` 后，Vernal 事务性写入 `spec`、`plan`、`tasks.json`（及渲染的 `tasks.md`）版本记录，Mission 状态直接进入等待一次确认（`WAITING_APPROVAL`）。
- 用户点击批准时，新增或复用原子审批发布动作：在单一事务内同步标记 `srs_approval` 通过并编译冻结工作包，不再要求用户批准 SRS 后再次触发 `plan`/`tasks`/`analyze` 或二次 `plan_approval`。

### 2.2 轻量交付 Run 2（单工作包直通原生交付）

在 `autodev/loopforge/bootstrap.py` 升级或派生轻量交付 Workflow（ID：`{project_id}-vernal-lite-deliver-{mode}-sop`）：
- 节点拓扑：`prepare (script) → implement (agent) → package_and_verify (script, rejectTo=implement, onFailure="reject", maxReworks=2) → review (agent, rejectTo=implement, onFailure="reject", maxReworks=2)`。
- `package_and_verify` 在打包候选文件或 Git 补丁前，确定性执行工作包声明的 `verify_cmds`（命令清单随前置上下文包固化注入）；任一验证命令返回非零即直接通过原生 `rejectTo` 打回 `implement` 节点修复，避免无效代码进入审查智能体。
- 当 `READY_LITE` 仅包含 1 个工作包时，启动交付直接派发该单条原生交付 Run，跳过 `autodev/scheduler.py` 的多任务轮询调度循环；Run 结束后直接进入现有质量证据记录、Diff 审查与人工交付签字合入流程。

### 2.3 批次 B 文件改动清单与强制减法清单

允许修改的文件：
- `autodev/models.py`
- `autodev/loopforge/bootstrap.py`
- `autodev/harnesses/loopforge_harness.py`
- `autodev/speckit/missions.py`
- `autodev/speckit/adapter.py`
- `autodev/speckit/service.py`
- `autodev/speckit/compiler.py`
- `autodev/speckit/validate_output.py`、`autodev/speckit/validate_output.cjs`
- `autodev/server/routers/speckit.py`、`autodev/server/routers/process.py`、`autodev/server/routers/planning.py`（前两者支持轻量一次确认冻结与触发交付；`planning.py` 仅允许修改 `start_slot_scheduler` 增加单包 `READY_LITE` 直通分流，确保手动启动与重启恢复一致）
- `tests/` 下对应测试文件

强制减法清单（缺一不可）：
- `READY_LITE` 路径禁止调用 `autodev/speckit/repair.py`。
- `READY_LITE` 路径禁止串行调用 `constitution`、`checklist`、`plan`、`tasks`、`analyze` 独立单步 Run。
- `READY_LITE` 单工作包交付禁止经过 `scheduler.py` 多任务队列循环，且不触发二次 `plan_approval` 阻断。
- 禁止为 `READY_LITE` 保留“新旧两套轻量规划切换开关”。

### 2.4 批次 B 验收标准（单元测试 + 真实环境实跑双门禁）

1. 自动化测试：
   - 覆盖 `LitePlanBundle` 三种模式（`NEEDS_CLARIFICATION`、`READY_FOR_APPROVAL`、`ESCALATE_STANDARD`）的 Python/Node 双校验与事务入库测试；
   - 覆盖单包 `READY_LITE` 一次批准即冻结并直通交付 Run 的端到端集成测试；
   - 全量 `.venv/bin/pytest -q` 零失败。
2. 真实环境实跑门禁（必须在本机 LoopForge 0.4.0 + 真实本机 Codex 执行并留存日志摘要，不可 Mock）：
   - 用一个真实低风险小需求（如带本地存储的待办清单小功能）从提交目标跑到交付候选生成；
   - 核验并记录四项实测指标：
     a. 需求清晰时规划阶段原生 Run 次数为 1（含一轮澄清时不超过 2）；
     b. 规划与编码前置准备均在 `prepare` 节点完成，模型对话记录中无手动执行 `restore_cmd`；
     c. 人工注入一次工作包校验错误（如故意漏覆盖一条 P0 需求），验证在同一次原生 Run 内由 `validate_lite_bundle` 通过 `rejectTo` 自动回环修正成功，未触发外层异常中断；
     d. `package_and_verify` 实跑工作包测试命令通过后进入 `review` 节点产出审查报告并回写 Vernal 候选证据。

---

## 3. 批次 C：标准通道收敛 + 统一失败协议 + 持久化 Run 对账器 + `completion.py` 瘦身

前置条件：批次 B 已通过真实环境实跑验收与独立审查。

目标：收拢标准通道规划步骤、彻底删除外层 `repair.py` 与 Web 进程内多步 `asyncio` 续跑链、建立全链路统一失败分类协议、并在治本解决回调权限后精简 `completion.py`。

### 3.1 标准通道规划步骤组合收敛

保留标准项目所需的宪章、详细设计、跨工作包 DAG 调度（`scheduler.py`）与人工门禁，将规划 6 次独立 Run 合并为 2 个原生组合 Workflow：
1. 标准规格组合 Workflow（`{project_id}-vernal-std-spec-sop`）：`prepare (script) → draft_spec (agent: pm) → validate_spec (script, rejectTo=draft_spec) → quality_check (agent: qa_lead, rejectTo=draft_spec, maxReworks=2)`。若 `quality_check` 发现需要用户决策的 `spec` 级阻断项，正常退出 Run 并向 Vernal 返回待澄清问题（`WAITING_DECISION`）；无阻断项则正常退出 Run 等待人工批准规格（`srs_approval`）。
2. 标准方案与工作包组合 Workflow（`{project_id}-vernal-std-plan-sop`）：`prepare (script) → draft_plan_and_packages (agent: director) → validate_and_compile (script, rejectTo=draft_plan_and_packages, maxReworks=2) → consistency_review (agent: qa_lead, rejectTo=draft_plan_and_packages, maxReworks=2)`。在单次原生 Run 内闭环完成技术方案、工作包拆解、编译规则校验与一致性检查。

### 3.2 统一失败分类协议与对外五态映射

在 `autodev/loopforge/protocol.py` 定义唯一失败分类枚举 `FailureCategory` 与对外状态映射：

| `FailureCategory` | 含义 | 唯一处置动作 |
|---|---|---|
| `TRANSIENT_TECH_ERROR` | 临时网络波动、执行器短时异常 | 原生节点 `maxAttempts` 重试 |
| `ARTIFACT_DEFECT` | 结构、编译校验或独立审查不通过 | 原生节点 `rejectTo` + `maxReworks` 回环 |
| `USER_DECISION_REQUIRED` | 缺少用户范围/费用/兼容承诺或到达人工基线门禁 | 正常结束当前 Run，转入 `WAITING_DECISION` |
| `ENV_OR_CONFLICT_BLOCKED` | 沙箱环境故障、工具权限明确拒绝、文件漂移或版本冲突 | 立即阻断并停止重试，输出明确恢复动作 |

统一对外 Mission 展示状态（供前端第 7.2 节消费，保留旧 `state` 字段或提供显式 `display_state` 保证现有测试平滑过渡）：
- `RUNNING`：原生 Run 正在运行且活跃节点 `reworkCount == 0`
- `REWORKING`：原生 Run 正在运行且活跃节点 `reworkCount > 0`（直接来自 LoopForge 原生节点事实）
- `WAITING_DECISION`：待回答阻断问题、待补前置依据或待人工批准冻结
- `REWORK_EXHAUSTED`：原生 `maxReworks` 耗尽导致 Run 失败，携带最后一次原生检验报告
- `EXECUTION_FAILED`：技术故障、环境异常或权限阻断

### 3.3 退役 Web 进程 `asyncio` 多步续跑，改为持久化单租约 Run 对账器

- `POST /vernal-api/missions/{feature}/continue` 仅执行前置检查、派发当前阶段对应的单条原生组合 Workflow、将 `(feature_id, stage, run_id, expected_baseline_sha)` 持久化至 `dispatch_records`（及 `mission` 记录）后立即返回 `{"started": true, "run_id": ...}`。不再在 FastAPI 进程内通过 `slot.plan_task` 挂起长协程串行推进多个 Run。
- 新增或复用单租约后台状态对账器（在 `autodev/loopforge/reconciler.py` 或合并进现有单租约后台循环）：周期性扫描状态为 `DISPATCHING`/`QUEUED`/`RUNNING` 的规划与轻量交付 `dispatch_records`，查询 LoopForge 远端 Run 终态；终态到达后以数据库事务幂等拉取产物、写入 `spec_revisions` / `work_packages`、更新 `dispatch_records` 为 `FINISHED`/`FAILED` 并推送领域事件。
- 服务进程重启时，对账器自动接管未完结的远端 `run_id`，不再依赖内存中的 `slot.plan_task` 与进程锁 `mission.lease`。`POST /vernal-api/missions/recover` 收缩为立即触发一次对账的兼容接口。

### 3.4 根治 `submit_gate_result` 授权问题并精简 `completion.py`

1. 排查并修复 `deploy/loopforge/start-runner.sh`、`deploy/loopforge/Dockerfile.sandbox` 及本机 Codex/Runner 工具授权配置，确保在受控环境下不再出现 `submit_gate_result requires approval, but approval policy is never`。
2. 对于后置存在确定性脚本节点（`validate` / `validate_lite_bundle` / `package_and_verify`）的规划与编码 Agent 节点，优先依赖原生进程正常退出加下游脚本节点验收产物，避免把 Agent 手工调用 MCP 回调作为唯一完成路径。
3. 在真实本机 Codex 与公共 Docker 沙箱均验证稳定后，精简 `autodev/loopforge/completion.py`：保留人工审批门禁保护（`HUMAN_APPROVAL_REQUIRED`）与权限拒绝硬阻断识别（`CALLBACK_PERMISSION_DENIED`），移除已失效的冗余启发式恢复分支。

### 3.5 批次 C 强制删除清单与验收标准

强制删除清单：
- 删除 `autodev/speckit/repair.py` 及其在 `missions.py`、`adapter.py`、路由与测试中的全部冗余调用。
- 移除 `missions.py` 中的 `mission.lease` 多步进程租约锁及 `slot.plan_task` 多步串行续跑逻辑。
- 删除已由原生 `rejectTo` 接管的旧版外层规划重试/分类状态代码。

验收标准：
1. `autodev/speckit/repair.py` 已不存在，代码库无残留导入。
2. 进程重启恢复测试：启动一条规划 Run 后模拟中止并重建 Vernal 服务实例，验证后台对账器自动对账远端终态并幂等入库，不重复创建原生 Run。
3. 真实环境双池端到端验收：在本机 Codex 与公共 Docker 沙箱各跑通一次标准多包与一次轻量单包完整交付（规划 → 审批 → 编码 → 确定性测试 → 独立审查 → Git 补丁/CI 回执），附完整运行记录与 `git diff --stat`。
4. 全量 `.venv/bin/pytest -q` 通过。

---

## 4. 每批交付报告固定格式

每完成一个批次，必须按以下结构汇报并暂停等待审查：

1. 本批基线与核验记录（分支、LoopForge 0.4.0 实证核验结论）。
2. 文件改动与强制删除清单核对（附 `git diff --stat` 净增删统计）。
3. 自动化测试结果（精确命令与通过项数）。
4. 真实环境实跑证据（批次 B 与批次 C 必填：Run ID、步骤数、耗时、回环验证记录）。
5. 遗留风险与需人工确认项（如有）。
