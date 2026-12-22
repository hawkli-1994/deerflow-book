# 第四章 · 项目结构与模块划分

> **本章目标**：
> 1. 熟悉 DeerFlow `2.3.0-dev` 的目录结构与后端三包划分（`harness`、`app`、`deerflow-extension-api`）
> 2. 掌握 `backend/app/` 应用层子模块与 `backend/packages/harness/deerflow/runtime/` 运行时模块的职责
> 3. 理解配置体系、依赖边界约束与二次开发扩展路径

## 4.1 整体目录结构

> **💡 最佳实践**：二次开发自定义技能时，建议放在 `skills/custom/`（已被 `.gitignore` 忽略）或通过托管集成目录管理，不要直接修改 `skills/public/` 中的内置公共技能，以避免上游升级时的合并冲突。

```text
deer-flow/
├── config.example.yaml                  # 主配置模板（模型、工具、沙箱、摘要、调度、插件）
├── extensions_config.example.json       # MCP Servers 与 Skills 状态扩展配置模板
├── Makefile                             # 根构建与开发启动命令（make dev / make start）
│
├── scripts/
│   ├── docker.sh                        # Docker 管理脚本
│   ├── serve.sh                         # 本地服务启动脚本
│   ├── doctor.py                        # 环境诊断
│   ├── verify_versions.sh               # 版本一致性校验（pyproject / package.json / Helm）
│   └── wizard/                          # 配置向导
│
├── docker/
│   ├── docker-compose.yaml              # 生产 Docker Compose 配置（默认 127.0.0.1:2026）
│   ├── docker-compose-dev.yaml          # 开发环境 Compose 配置
│   ├── provisioner/                     # 可选 K8s Sandbox Provisioner
│   └── nginx/
│       ├── nginx.conf                   # Docker 环境 Nginx 配置
│       └── nginx.local.conf             # 本地开发 Nginx 配置
│
├── backend/                             # 后端工程（三包架构：app + harness + extension-api）
│   ├── pyproject.toml                   # 应用层依赖声明（deer-flow 2.3.0-dev）
│   ├── app/                             # [包 1] 应用层（未发布，导入前缀 app.*）
│   │   ├── gateway/                     # FastAPI Gateway（8001）+ 嵌入式 LangGraph 兼容路由
│   │   ├── channels/                    # IM 渠道集成（飞书、Slack、Telegram、Discord、钉钉等）
│   │   ├── mcp_tasks/                   # 长耗时 MCP 任务的持久化服务（McpTaskService）
│   │   ├── scheduler/                   # 定时任务后台调度与通知投递服务
│   │   └── subagent_batches/            # 子代理批次编排、续跑与身份管理
│   ├── packages/
│   │   ├── harness/                     # [包 2] 核心框架（deerflow-harness，导入前缀 deerflow.*）
│   │   │   └── deerflow/
│   │   │       ├── agents/              # Lead Agent、ThreadState、记忆、任务连续性与中间件
│   │   │       ├── runtime/             # 嵌入式运行时：runs/、checkpointer/、stream_bridge/、store/
│   │   │       ├── subagents/           # 子代理注册、状态契约与后台执行器
│   │   │       ├── tools/               # 内置工具、工具来源标记与延迟工具搜索
│   │   │       ├── mcp/                 # MCP 客户端、缓存与工具适配
│   │   │       ├── skills/              # Skill 目录、解析、投影、安装、校验与安全扫描
│   │   │       ├── sandbox/             # Sandbox 抽象、租约管理、本地实现与工具
│   │   │       ├── extensions/          # 插件加载、Placement 锚点注入与顺序校验
│   │   │       ├── guardrails/          # 护栏中间件与 Provider 抽象
│   │   │       ├── authz/               # 授权适配器与主体解析
│   │   │       ├── approvals/           # HITL 人工审批中间件
│   │   │       ├── community/           # Tavily、Jina、Exa、AIO Sandbox 等社区集成
│   │   │       ├── config/              # 配置模型与热重载逻辑
│   │   │       ├── models/              # 模型工厂、Fallback 与供应商适配
│   │   │       ├── persistence/         # 持久化存储实现
│   │   │       ├── projects/            # 项目与文档架核心逻辑
│   │   │       ├── storage/             # BlobRef 等对象存储抽象
│   │   │       ├── uploads/             # 上传文件管理
│   │   │       └── client.py            # 嵌入式 Python SDK：DeerFlowClient
│   │   └── extension-api/               # [包 3] 插件扩展契约（deerflow-extension-api）
│   │       └── deerflow_extension_api/  # 宿主无关的插件接口、Placement、Provenance 等契约
│   ├── tests/                           # 后端测试（含 test_harness_boundary.py 等架构护栏）
│   ├── docs/                            # 后端架构与子系统文档
│   ├── langgraph.json                   # 仅用于 LangGraph Studio / 工具链兼容（非默认入口）
│   └── Makefile
│
├── frontend/                            # Next.js 16 + React 19 前端应用
│   ├── src/
│   │   ├── app/                         # Next.js App Router
│   │   ├── components/                  # React 组件（workspace / landing / docs / ui）
│   │   ├── core/                        # API、线程流、模型、记忆、Skills、MCP 等核心逻辑
│   │   ├── hooks/                       # React Hooks
│   │   ├── lib/                         # 通用工具
│   │   └── styles/                      # 全局样式
│   ├── tests/                           # 前端测试
│   └── Makefile
│
└── skills/                              # Agent Skills
    ├── public/                          # 内置公共 Skills（随仓库提交）
    └── custom/                          # 用户自定义 Skills（本地创建，已 gitignore）
```

## 4.2 后端三包架构与核心模块详解

DeerFlow 2.3 后端由**三个清晰的 Python 包**组成，彻底解耦了可复用的 Agent 框架、应用服务和第三方插件契约：

| 包位置 | 包名 / 导入前缀 | 角色与依赖方向 |
|--------|-----------------|----------------|
| `backend/packages/harness/` | `deerflow-harness` / `deerflow.*` | 可独立发布的 Agent 核心框架；依赖 `deerflow-extension-api`，**绝不导入 `app.*`** |
| `backend/app/` | `deer-flow` / `app.*` | 应用层服务（Gateway、Channels、Scheduler 等）；依赖 `deerflow` 与 `deerflow-extension-api` |
| `backend/packages/extension-api/` | `deerflow-extension-api` / `deerflow_extension_api.*` | 轻量级、宿主无关的扩展契约包，供插件与宿主共同依赖 |

单向依赖边界由 CI 中的 `backend/tests/test_harness_boundary.py` 强制守护，防止应用层逻辑反向渗透进 Harness。

### 4.2.1 应用层：`backend/app/`

`backend/app/` 包含五个一级子目录，共同支撑完整的服务化运行：

#### 1. Gateway API（`backend/app/gateway/`，端口 `8001`）

FastAPI 应用，同时提供业务 REST API 与 **LangGraph 兼容的嵌入式运行时接口**（Nginx 将 `/api/langgraph/*` 重写至 Gateway 原生 `/api/*`）。

**核心路由（`backend/app/gateway/routers/`）：**

| 文件 | 路由 | 说明 |
|------|------|------|
| `routers/thread_runs.py` | `/api/threads/{thread_id}/runs` | Thread 级 Run 生命周期与 SSE 流式执行 |
| `routers/runs.py` | `/api/runs` | 无状态 Run 执行 |
| `routers/threads.py` | `/api/threads/{thread_id}` | Thread 状态与本地文件系统目录清理 |
| `routers/models.py` | `/api/models` | 模型列表与能力配置 |
| `routers/agents.py` | `/api/agents` | 自定义 Agent CRUD 与版本化导入导出 |
| `routers/mcp.py` / `routers/mcp_tasks.py` | `/api/mcp`, `/api/mcp-tasks` | MCP Server 管理与长耗时 MCP 任务状态查询 |
| `routers/skills.py` / `routers/skill_mutations.py` | `/api/skills` | Skills 注册、启停与安装变更 |
| `routers/memory.py` | `/api/memory` | 全局记忆管理 |
| `routers/uploads.py` | `/api/threads/{thread_id}/uploads` | 文件上传与文档转换 |
| `routers/artifacts.py` | `/api/threads/{thread_id}/artifacts` | 生成物（Artifacts）服务 |
| `routers/projects.py` / `project_documents.py` / `trash.py` | `/api/projects`, `/api/trash` | 项目空间、文档架与回收站管理 |
| `routers/scheduled_tasks.py` | `/api/scheduled-tasks` | 定时任务管理 |
| `routers/subagent_batches.py` | `/api/subagent-batches` | 子代理批次管理 |
| `routers/channels.py` | `/api/channels` | IM 渠道管理 |
| `routers/suggestions.py` | `/api/threads/{thread_id}/suggestions` | 对话后续建议 |

**分阶段 Thread 删除设计：**
```python
# Gateway 删除对话分为两步：
# 1. DELETE /api/langgraph/threads/{thread_id}
#    → 经 Nginx 重写至 Gateway 嵌入式运行时，清理 Checkpoint / 线程状态
# 2. DELETE /api/threads/{thread_id}（routers/threads.py）
#    → 通过 Paths.delete_thread_dir() 递归清理本地用户数据目录
```

#### 2. 其他应用层子模块

| 目录 | 核心模块 | 职责 |
|------|----------|------|
| `backend/app/channels/` | 飞书 / Slack / Telegram / Discord / 钉钉等适配器 | 将外部 IM 平台消息桥接到同一套 Gateway 运行时，并施加非交互/通道信任边界策略 |
| `backend/app/mcp_tasks/` | `service.py`, `errors.py` | 持久化 `McpTaskService`（基于数据库租约行），将长耗时远程 MCP 任务 ID 与轮询剥离出 Agent 主循环 |
| `backend/app/scheduler/` | `service.py`, `notification_delivery.py`, `notification_text.py` | 受 `config.yaml → scheduler.enabled` 控制的后台定时任务调度器，复用同一套 Gateway Run 生命周期（调度器只决定“何时跑”，不重造“怎么跑”） |
| `backend/app/subagent_batches/` | `service.py`, `continuation.py`, `identity.py` | 子代理批次编排、身份追踪与批处理续跑协调 |

### 4.2.2 Agents 与 Runtime（`backend/packages/harness/deerflow/`）

在 DeerFlow 2.3 中，**Checkpointer 与运行时编排已统一归口到 `deerflow/runtime/`**，而不再位于旧版的 `agents/checkpointer/`：

#### Agents（`backend/packages/harness/deerflow/agents/`）

**职责：** Lead Agent 组装、状态模型定义、记忆与中间件实现。

**入口：** `packages/harness/deerflow/agents/lead_agent/agent.py:make_lead_agent`

```text
agents/
├── factory.py             # create_deerflow_agent() SDK 级入口
├── features.py            # RuntimeFeatures 特性声明
├── assembly_descriptor.py # Agent 装配描述符
├── thread_state.py        # 21 字段 ThreadState、12 个 Reducer 与 DeltaThreadState
├── goal_state.py          # GoalState / GoalOutcomeState 目标状态模型
├── human_input.py         # 人工输入结构定义
├── interaction_policy.py  # 交互策略控制
├── lead_agent/            # 主控 Agent
│   ├── agent.py           # make_lead_agent() 与 build_middlewares()
│   └── prompt.py          # System Prompt 模板与 Skill 元数据组装
├── middlewares/           # 61 个模块、35+（47 个）AgentMiddleware 类
├── memory/                # 持久记忆存储、摘要与异步更新
└── task_continuity/       # 跨轮次任务笔记通道（TaskNotesChannel）
```

#### Runtime（`backend/packages/harness/deerflow/runtime/`）

**职责：** 支撑 FastAPI Gateway 嵌入式运行时的核心引擎，包括 Run 调度、Checkpointer、流式事件桥接与增量状态模式控制。

```text
runtime/
├── runs/                  # Run 生命周期引擎
│   ├── manager.py         # RunManager（运行注册、并发与取消）
│   ├── worker.py          # run_agent() 后台执行 worker
│   ├── input_control.py   # 运行中人工输入（steer / follow-up）控制器
│   ├── inputs.py          # 输入归一化与清洗
│   ├── schemas.py         # Run / Thread 请求与响应模型
│   └── store/             # Run 元数据持久化存储
├── checkpointer/          # LangGraph Checkpointer Provider（从旧 agents/checkpointer/ 迁移至此）
│   ├── provider.py        # 同步 Checkpointer 工厂
│   ├── async_provider.py  # 异步 Checkpointer 工厂
│   ├── cached_saver.py    # 带缓存的 Checkpoint Saver 包装
│   ├── seed.py            # 历史状态种子注入
│   └── thread_spans.py    # 线程跨度追踪
├── stream_bridge/         # SSE 流式事件桥接
│   ├── base.py            # StreamBridge 抽象基类
│   ├── memory.py          # 单进程内存实现
│   └── redis.py           # 多 Worker Redis Pub/Sub 实现
├── checkpoint_mode.py     # Full / Delta Checkpoint 模式与快照频率解析
├── checkpoint_state.py    # Checkpoint 状态读写与恢复
├── events/                # 标准运行时事件目录（catalog）
├── store/                 # LangGraph BaseStore 封装
├── journal.py             # 运行审计日志（Journal）
└── user_context.py        # 运行时用户身份与上下文解析
```

#### Subagents（`backend/packages/harness/deerflow/subagents/`）

子代理独立成包，通过 `SubagentExecutor` 在后台并发执行并回传结构化结果：

```text
subagents/
├── config.py              # 子代理配置模型
├── executor.py            # SubagentExecutor 后台执行器
├── registry.py            # 子代理注册表
├── status_contract.py     # 子代理终态契约（SUBAGENT_STATUS_VALUES）
└── builtins/              # 内置子代理定义
```

### 4.2.3 Extension API（`backend/packages/extension-api/`）

`deerflow-extension-api` 是后端三包架构中的第三包，提供宿主无关的稳定插件契约，位于 `backend/packages/extension-api/deerflow_extension_api/`：

- **`placement.py`**：定义 `Placement` 锚点（`MODEL_LOGICAL`、`MODEL_PHYSICAL`、`TOOL_VISIBLE`、`TOOL_RAW`、`STANDARD`），让插件无需硬编码索引即可安全注入中间件链。
- **`assembly.py` / `plugins.py` / `contracts.py`**：定义 `AgentScope`、`AgentBuildContext` 及插件注册契约，由 Harness 中的 `deerflow.extensions.stack.compose_with_extensions()` 统一合并。
- **`provenance.py` / `auth.py` / `state.py`**：定义消息来源标记（`provenance_kwargs()`）、主体解析与扩展状态隔离契约，供 `app/gateway/` 与 `deerflow` 共同消费。

### 4.2.4 Skills（`backend/packages/harness/deerflow/skills/`）

**职责：** Skill 发现、解析、权限投影、安装与静态安全扫描。

```text
skills/
├── catalog.py             # Skill 目录与索引
├── parser.py              # SKILL.md 解析与 frontmatter 提取
├── projection.py          # 将允许访问的 Skill 投影至沙箱 /mnt/skills
├── installer.py           # Skill 安装器
├── validation.py          # Skill 结构校验
├── security_scanner.py    # 安全扫描
├── slash.py               # /skill-name 显式斜杠指令解析
├── storage/               # Skill 存储抽象（支持用户级隔离）
├── review/                # 只读质量评审支持（review_skill_package）
└── types.py               # 类型定义
```

### 4.2.5 Sandbox（`backend/packages/harness/deerflow/sandbox/`）

**职责：** 代码执行隔离环境与租约生命周期管理。

```text
sandbox/
├── sandbox.py             # Sandbox 抽象基类
├── sandbox_provider.py    # SandboxProvider 抽象
├── middleware.py          # SandboxMiddleware（Layer 2 中间件）
├── lease.py               # 沙箱租约与回收管理
├── tools.py               # 沙箱文件与命令工具（bash / read_file / write_file / str_replace / ls）
├── search.py              # 沙箱内搜索
├── security.py            # 路径与命令安全策略
├── warm_pool.py           # 沙箱预热池
└── local/                 # 本地 Sandbox 实现（仅开发用）
    ├── local_sandbox.py
    └── local_sandbox_provider.py
```

远程容器沙箱供应商（如 AIO Sandbox）位于 `backend/packages/harness/deerflow/community/aio_sandbox/`。

## 4.3 前端结构（`frontend/`）

```text
frontend/
├── src/
│   ├── app/               # Next.js 16 App Router（/workspace/chats/[thread_id] 等）
│   ├── components/        # React 组件（workspace/、landing/、docs/、自动生成的 ui/）
│   ├── core/              # API 单例、线程流、状态、模型、Skills、MCP、Memory 等核心逻辑
│   ├── hooks/             # 自定义 Hooks
│   ├── lib/               # 通用工具（cn() 等）
│   └── styles/            # Tailwind v4 全局样式
├── tests/                 # 前端测试
└── public/                # 静态资源
```

## 4.4 开发命令

```bash
# 后端测试与架构边界检查
cd backend
uv run pytest
uv run pytest tests/test_harness_boundary.py

# 前端类型与代码检查
cd frontend
pnpm check

# 格式化
cd backend && make format          # ruff
cd frontend && pnpm format:write   # prettier
```

## 4.5 配置体系

> **🏢 企业级建议**：生产环境避免使用 `.env` 明文文件管理密钥，建议使用 Vault、AWS Secrets Manager 或 Kubernetes Secrets 等专用密钥管理系统。

### config.yaml - 主配置
```yaml
models:
  - name: gpt-4
    use: langchain_openai:ChatOpenAI
    model: gpt-4

sandbox:
  use: deerflow.community.aio_sandbox:AioSandboxProvider
```

### extensions_config.json - 扩展配置
```json
{
  "mcpServers": {},
  "skills": {}
}
```

## 4.6 DeerFlow 二次开发扩展点

| 扩展点 | 位置 | 说明 |
|--------|------|------|
| **第三方插件（推荐）** | `deerflow-extension-api` + `config.yaml → plugins:` | 基于 `Placement` 锚点注入自定义 `AgentMiddleware` 与工具，免改核心代码 |
| **自定义中间件** | `backend/packages/harness/deerflow/agents/middlewares/` | 继承 LangChain `AgentMiddleware` 实现审批、审计、上下文改写逻辑 |
| **子代理类型** | `backend/packages/harness/deerflow/subagents/` | 新增专业领域子代理 |
| **Skill** | `skills/custom/` | 企业专用技能包（遵循 `SKILL.md` 格式） |
| **Memory** | `backend/packages/harness/deerflow/agents/memory/` | 自定义记忆存储后端与提取策略 |
| **IM 渠道** | `backend/app/channels/` 与 `backend/app/gateway/routers/channels.py` | 接入企业微信、飞书、Slack 等 IM 平台 |

## 4.7 本章小结

本章梳理了 DeerFlow `2.3.0-dev` 的项目目录结构与模块边界：

1. **后端三包架构**：`backend/packages/harness/`（核心框架）、`backend/app/`（FastAPI Gateway、Channels、MCP Tasks、Scheduler、Subagent Batches）与 `backend/packages/extension-api/`（插件契约）职责分明，搭配 `frontend/` 构成完整工程。
2. **运行时归口 `deerflow/runtime/`**：嵌入式运行时的 `runs/`、`checkpointer/`（已从旧 `agents/checkpointer/` 迁出）与 `stream_bridge/` 统一收口于 Harness 运行时包。
3. **严格依赖护栏**：`app` 单向依赖 `deerflow`，插件通过 `deerflow-extension-api` 接入，避免耦合内部实现细节。
4. **工程化工具链**：`uv` + `pytest` + `ruff`（后端）与 `pnpm` + `prettier`（前端）配合架构边界测试保障代码质量。

> **💡 最佳实践**：自定义企业插件优先基于 `deerflow-extension-api` 独立打包并通过 `config.yaml → plugins:` 启用；自定义 Skill 优先放在 `skills/custom/` 目录，避免污染 `skills/public/`。

---

**下一步**：阅读第五章，深入理解 Agent 核心的 `ThreadState`、`DeltaThreadState` 与分层 `AgentMiddleware` 编排逻辑。
