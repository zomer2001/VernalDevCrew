# Vernal

Vernal 是基于腾讯开源项目 [LoopForge](https://github.com/Tencent/LoopForge) 的多智能体研发工作台。你可以从一句需求、本机代码目录或远端 Git 分支开始，审阅规格与工作包，查看智能体执行了哪些命令，并在里程碑通过验收后取得交付物。

## 工作台能做什么

* **规划与审批**。轻量需求可以在同一次规划中生成规格、方案和工作包。批准后，单工作包直接进入交付。标准通道保留规格审批、详细设计与跨工作包依赖调度。
* **跟踪一次真实执行**。规划和开发页面按 LoopForge 节点展示当前角色、返工轮次、工具调用和终端输出。已运行时长、最近活动和连接状态分别显示。远端日志暂时不可读时，任务流可以显示已记录的项目事件。
* **识别何时需要人处理**。「自动修正中」表示同一次运行正在返工。「自动修正已暂停」时可展开具体问题。「执行故障」时可查看原因，失败的规划步骤支持显式重试。
* **选择执行与交付方式**。本机执行器复用已登录的 CLI，公共 Docker 池使用部署端配置的凭据。文件模式在里程碑合入后提供 ZIP，Git 模式将结果写入交付分支。

## 系统架构

Vernal 提供同源网关、规格与工作包管理、审批和交付记录。LoopForge 管理原生 Workflow、Issue、Run 和节点返工，由选定的 Runner 执行脚本或调用编码工具。Vernal 根据已保存的 Run 标识读取执行进展，服务重启后可继续对账。LoopForge 使用 MySQL，Vernal 项目记录保存在各工作区的 SQLite 数据库。

## 快速开始

### 前置条件

1. **Docker**：
   - macOS：安装 Docker Desktop 或 Colima；
   - Linux / 麒麟（Kylin Linux）：安装 Docker 与 `docker compose` 插件。
2. 使用个人额度时，在自己的电脑上安装所选 CLI 并完成登录。使用公用额度时，个人电脑只需浏览器，管理员在部署端配置模型 Key。
3. 默认容器部署由镜像提供 Python。

### 启动平台

```bash
git clone https://github.com/zomer2001/VernalDevCrew.git
cd VernalDevCrew
./vernal.sh
```

1. 访问统一入口并登录，打开左侧「Vernal 工作台」。[打开本机平台](http://127.0.0.1:8787)
2. 第一次部署时，为后台调度准备一个能访问目标项目的 LoopForge 服务账号。在终端运行 `./vernal.sh --service-identity`，按提示录入该账号的 API 令牌，再运行 `./vernal.sh` 加载凭据。
3. 使用本机 CLI 时，在「系统设置」查看「本机已检测工具」及服务健康状态。如果网关已启动但 Runner 仍未上线，运行 `./vernal.sh --doctor` 查看诊断，按需用 `./vernal.sh --restart-runner` 重连。
4. 需要接入本机目录时，可用 `./vernal.sh --mount ~/Projects` 指定已有项目根目录。已有 Git 项目使用所选分支的已提交版本建立副本，验收后可在原仓库检查里程碑交付分支。

### 选择项目来源和执行池

新项目可输入想法或上传文档。本机项目可选空目录、普通源码目录或已有 Git 分支。含有二进制素材或超过 4 MiB 的普通源码目录自动建立 Git 基线，在标准部署中通过私有 Gitea 镜像保存基线和交付分支。远端 Git 项目使用仓库 URL 和分支，私有 HTTPS 仓库可在启动台填写读写令牌。

在「系统设置」选择「本机执行器」或「公共 Docker」，再保存默认执行模型。公共池需要管理员配置模型端点并授权当前项目。本机 CLI 的登录状态只供相应 Runner 使用。部署与协作细节见[使用指南](USAGE_GUIDE.md)。

### 从需求到交付

点击顶栏「新建 / 接入项目」选择项目来源，随后在「研发工作台」沿五个阶段推进。

| 阶段 | 在工作台中的操作 |
| --- | --- |
| 明确需求 | 写明目标、修改范围和验收条件。出现阻断问题时逐项回答，再继续规划。 |
| 审定规格 | 阅读规格和质量检查结果。工作台会显示尚未解决的问题，以及当前文档版本能否批准。 |
| 确认方案 | 核对工作包的修改范围、依赖与验证命令。单包轻量任务在批准时一并冻结，直接进入开发。 |
| 开发与验证 | 选择工作包查看当前节点、执行器、工具调用和验证结果。需要看全局依赖时，在页面下方展开「任务依赖图 (DAG)」或「并发工位」。 |
| 验收交付 | 核对审查结论和当前候选版本的集成结果，满足门禁后签收。文件模式可下载成品包，Git 模式可查看交付分支。 |

工作台的五步是用户操作顺序。项目实际启用哪些审查、测试和 CI 门禁，由流程模板决定。文件已打包表示候选产物可供审查，正式交付以里程碑合入记录为准。

## 执行器与模型

「系统设置」展示当前项目的执行池、默认执行模型和工具探测结果。需要按角色指定模型或调整并发数时，可在工作区的 `.autodev/config.toml` 中配置。

| 执行器 | 标识 | 说明 |
| :--- | :--- | :--- |
| **自动探测** | `auto`（默认） | 按 `codex → codebuddy → opencode → dsh → claude-code` 顺序自动选用本机已就绪工具 |
| **Codex CLI** | `codex` | 复用本机 Codex 登录态或 OpenAI Key |
| **CodeBuddy** | `codebuddy` | 腾讯 CodeBuddy CLI，适合国内网络与国产环境 |
| **OpenCode** | `opencode` | 开源多模型 CLI，支持 DeepSeek / 通义千问 / 本地 Ollama / vLLM |
| **DeepSeek Harness** | `dsh` | DeepSeek 官方无头 Harness CLI |
| **Claude Code** | `claude-code` | Anthropic Claude Code CLI |

## 内置开源资产与四泳道 SOP

### 1. 内置 Skill 库（`autodev/assets/skills/`）
平台默认内置 5 套精选研发技能，并在绑定/切换项目时自动注入 LoopForge：
- `frontend-design`：现代前端排版、配色克制、响应式布局与触控/键盘交互规范
- `webapp-testing`：本地 HTTP 静态服务验证、ES Module 加载校验与无头冒烟测试
- `test-driven-development`：严格红绿灯 TDD 纪律，杜绝空壳假测试
- `systematic-debugging`：根因定位与最小外科手术修复规范，禁止盲猜乱改
- `security-review`：契约一致性、路径白名单、安全漏洞与测试真实性独立审查清单

> **扩展自定义 Skill**：只需将任意符合 `SKILL.md` 规范的开源技能文件夹放入 `autodev/assets/skills/<技能名>/`，下次绑定或切换项目时即会自动同步进底座。

### 2. 预置 MCP 目录与四泳道 SOP
- **预置 MCP 插件**：自动向 LoopForge MCP 目录注册 **Playwright 无头浏览器 MCP** 与 **Context7 实时文档 MCP**（默认仅注册不强绑角色，避免离线/内网环境启动报错；联网环境可在角色配置中一键勾选启用）。
- **四泳道任务自动分流**：派发开发任务时自动按角色、白名单文件类型与关键词路由至对应专项 SOP：
  - **后端逻辑泳道**（默认）：挂载 TDD + 根因排障技能
  - **前端界面泳道**：挂载 `frontend-design` + `webapp-testing` 技能
  - **契约文档泳道**：聚焦接口 Schema 稳定性与机器校验
  - **缺陷修复泳道**：强制先复现失败用例再做最小补丁回归

---

## 多人局域网协作与麒麟（Kylin Linux）部署

- **局域网共享使用**：主机执行 `./vernal.sh --host 0.0.0.0`，局域网内其他成员直接通过浏览器访问 `http://<主机IP>:8787` 即可共同参与圆桌评审、任务监控与产物下载；需要各自贡献算力时可在「设置 → 执行机器」接入本机 Runner。
- **麒麟（Kylin Linux）迁移**：内置多架构 [Dockerfile](Dockerfile)（同时支持 `linux/amd64` 与 `linux/arm64`），拷贝仓库至已安装 Docker 的麒麟主机后直接执行 `./vernal.sh` 即可启动，并可配合 `CodeBuddy`、`DeepSeek Harness (dsh)` 或 `OpenCode`（直连 DeepSeek / 内网 Ollama / vLLM）实现纯国产化闭环。

---

## 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `./vernal.sh` | **默认纯容器模式**：一键拉起 LoopForge 底座、容器版 Vernal（`8787`）与本机 Runner |
| `./vernal.sh --pack` | 将当前平台的五个 Docker 镜像与启动脚本导出到 `dist/`，供同架构设备离线安装 |
| `./vernal.sh --build` | 修改源码后重新构建 Vernal 镜像并启动 |
| `./vernal.sh --host 0.0.0.0` | 开放局域网监听地址 |
| `./vernal.sh --stop` | 优雅停止全部容器与本机 Runner（所有数据完好保留） |
| `./vernal.sh --dev` | 开发者本机 `.venv` 调试模式 |
| `./deploy/loopforge/up.sh` | 单独启动或检查 LoopForge + MySQL + Gitea 容器栈 |
| `./deploy/loopforge/start-runner.sh` | 单独启动或重连本机 `agentflow-runner`（默认并发 3） |
| `.venv/bin/pytest -q` | 运行 Python 单元测试与集成测试 |
| `node --test tests/*.mjs` | 运行前端工作台与执行流测试 |

---

## 项目目录结构与扩展文档

```text
├── vernal.sh                  # 一键启动与停止入口（默认容器模式 / --dev 开发模式）
├── Dockerfile                 # 多架构 Vernal 容器镜像（amd64 / arm64）
├── autodev/
│   ├── assets/skills/         # 内置与可扩展开源 SKILL.md 资产目录
│   ├── harnesses/             # LoopForgeHarness 及多 CLI 适配器
│   ├── loopforge/             # LoopForge REST 客户端、资产自动装配与桥接调度
│   ├── server/                # 同源反向代理网关、REST/SSE 接口与蓝图风格前端
│   ├── council.py             # 两轮多智能体架构评审圆桌与人类插话重裁
│   ├── engine.py              # 编排引擎、蓝图规划、滚动拆单与总监仲裁
│   └── scheduler.py           # 并行工位调度器、确定性验证门禁与交付打包
├── deploy/loopforge/          # LoopForge + MySQL + Gitea 编排与 Runner 脚本
├── tests/                     # 全量自动化单元测试与集成测试
├── USAGE_GUIDE.md             # 详细日常使用、协作与麒麟迁移手册
└── ROADMAP_AND_ASSETS.md      # 开源资产扩充清单与后续演进路线
```

- 详细操作与应急排查手册：[USAGE_GUIDE.md](USAGE_GUIDE.md)
- 标准化七阶段研发流水线任务书：[CODEX_PIPELINE_PLATFORM_SPEC.md](CODEX_PIPELINE_PLATFORM_SPEC.md)
- 演进路线与架构蓝图：[ROADMAP_V2.md](ROADMAP_V2.md) · [ROADMAP_AND_ASSETS.md](ROADMAP_AND_ASSETS.md)

## 标准化七阶段研发流水线

平台内置可配置的 **Process-as-Code** 工程流程引擎，覆盖 **需求分析 → 架构设计 → 详细设计 → AI 辅助编码 → 人工代码审查 → 自动化测试与质量门禁 → 持续集成与交付**：

1. **流程阶段门禁（`autodev/process/`）**：提供 `legacy`、`standard`、`feature`、`bugfix`、`doc_reverse` 及轻量交付模板 `quick-prototype`。在「研发工作台」可以查看当前审批的前置条件，按权限签字放行或填写豁免原因。
2. **规范文档中心与详细设计（`autodev/docs_center/`）**：支持 `arc42/MADR/EARS` 与 `GB/T 8567` 双规范模板，自动校验详细设计中的 `P0` 需求双向覆盖与测试用例绑定，支持多版本对比及一键导出 `.docx` / `.zip` 归档包。
3. **人机协同 Code Review（`autodev/review/`）**：支持 `off / risk / milestone / all` 四档审查策略；高风险变更（触及契约、子进程/鉴权敏感代码、多轮返工）自动进入「审查与交付」工作台，支持逐行评论与一键打回编码智能体返工。
4. **多维代码质量门禁（`autodev/quality/`）**：内置 AST 假测试检测（拦截空壳测试、`assert True`、无断言、整文件跳过、吞异常）、硬编码密钥扫描、增量 Lint、变更行覆盖率与离线 Semgrep SAST。
5. **持续集成与版本交付（`autodev/ci/`）**：支持内置 Gitea Actions（`ci` profile）及外部 GitLab / Jenkins / Webhook 适配，CI 失败自动派发 `bugfix` 泳道任务进入闭环修复，合入时自动打标签并归档 Release Notes 与测试报告。
