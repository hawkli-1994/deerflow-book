# 第三章 · 架构总览

> **本章目标**：
> 1. 掌握 DeerFlow `2.3.0-dev` 的分层架构与嵌入式 LangGraph 兼容运行时（Client → Nginx → FastAPI Gateway）
> 2. 理解 Nginx 路由重写、默认回环入口（Loopback-by-default）以及后端三包边界（Harness / App / `deerflow-extension-api`）
> 3. 了解 `ThreadState` / `DeltaThreadState` 状态流转与分层 `AgentMiddleware` 中间件链的协作机制

## 3.1 系统架构图

在 DeerFlow 2.3 中，Agent 运行时不再作为独立的 LangGraph Server 进程运行，而是**直接嵌入在 FastAPI Gateway（8001 端口）中**。Nginx（2026 端口）作为唯一的对外反向代理入口，通过路径重写将 `/api/langgraph/*` 转发给 Gateway 内部的 LangGraph 兼容运行时：

```text
┌──────────────────────────────────────────────────────────────────────────┐
│                              Client (Browser)                            │
└─────────────────────────────────┬────────────────────────────────────────┘
                                  │
                                  ▼
┌──────────────────────────────────────────────────────────────────────────┐
│                          Nginx (Port 2026)                               │
│                  Unified Reverse Proxy Entry Point                       │
│            Default Bind: "${BIND_HOST:-127.0.0.1}:${PORT:-2026}:2026"    │
│  ┌────────────────────────────────────────────────────────────────────┐  │
│  │  /api/langgraph/*  →  Gateway LangGraph-compatible runtime (8001)  │  │
│  │                       (rewritten to Gateway native /api/*)         │  │
│  │  /api/*            →  Gateway REST APIs (8001)                     │  │
│  │  /*                →  Frontend (3000)                              │  │
│  └────────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────┬────────────────────────────────────────┘
                                  │
          ┌───────────────────────┴───────────────────────┐
          │                                               │
          ▼                                               ▼
┌─────────────────────────────────────────────┐ ┌─────────────────────────┐
│             Gateway API (Port 8001)         │ │   Frontend (Port 3000)  │
│        (Internal Only, Never Published)     │ │                         │
│                                             │ │  - Next.js 16 App       │
│  ┌───────────────────────────────────────┐  │ │  - React 19 UI          │
│  │   Embedded LangGraph-Compatible       │  │ │  - @langchain/          │
│  │   Agent Runtime (deerflow/runtime/)   │  │ │    langgraph-sdk        │
│  │   • RunManager / run_agent()          │  │ │  - TanStack Query       │
│  │   • StreamBridge (SSE Streaming)      │  │ └─────────────────────────┘
│  │   • Checkpointer & Delta State        │  │
│  └───────────────────────────────────────┘  │ ┌─────────────────────────┐
│  ┌───────────────────────────────────────┐  │ │ Provisioner (Port 8002) │
│  │   FastAPI REST Routers                │  │ │  (Optional: K8s /       │
│  │   • Models / Agents / MCP / Skills    │  │ │   Provisioner Sandbox)  │
│  │   • Uploads / Artifacts / Projects    │  │ └─────────────────────────┘
│  │   • Scheduled Tasks / Channels / Runs │  │
│  └───────────────────────────────────────┘  │
└──────────────────────┬──────────────────────┘
                       │
                       ▼
┌──────────────────────────────────────────────────────────────────────────┐
│                         Shared Configuration                             │
│  ┌─────────────────────────┐  ┌────────────────────────────────────────┐ │
│  │      config.yaml        │  │      extensions_config.json            │ │
│  │  - Models / Tools       │  │  - MCP Servers                         │ │
│  │  - Sandbox / Scheduler  │  │  - Skills State                        │ │
│  │  - Summarization        │  │  (Runtime-editable via Gateway API)    │ │
│  │  - Operator Plugins     │  │                                        │ │
│  └─────────────────────────┘  └────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────┘
```

### 服务拓扑与默认回环安全边界（Loopback-by-default）

无论是本地 `make dev` / `make start` 还是 Docker Compose 部署，DeerFlow 都遵循统一的服务拓扑与安全约束：

| 服务 | 端口 | 职责 | 对外暴露策略 |
|------|------|------|--------------|
| **Nginx** | `2026` | 统一反向代理入口，浏览器直接访问此端口 | 默认仅绑定回环地址 `127.0.0.1:2026`（`${BIND_HOST:-127.0.0.1}:${PORT:-2026}:2026`） |
| **Gateway API** | `8001` | FastAPI REST API + 嵌入式 LangGraph 兼容 Agent 运行时 | 仅内部监听 `127.0.0.1` 或容器内网，**绝不对外发布端口** |
| **Frontend** | `3000` | Next.js Web 交互界面 | 仅通过 Nginx 代理访问 |
| **Provisioner** | `8002` | 可选服务，仅在 K8s / Provisioner 沙箱模式下启用 | 内部调用 |

> **🔒 安全约束**：上游 CI 通过 `backend/tests/test_compose_default_bind_host.py` 和 `backend/tests/test_local_dev_loopback_bind.py` 强制约束默认回环绑定，禁止无显式绑定地址的 `0.0.0.0` 暴露。在非回环网络部署前，务必前置企业级网关并启用认证与 TLS。

### 后端三包分层（Harness / App / Extension API）

DeerFlow 后端在代码组织上划分为三个职责清晰的包，并存在**严格的单向依赖规则**：

1. **Harness**（`backend/packages/harness/deerflow/`，导入前缀 `deerflow.*`）：可独立发布的 Agent 核心框架，包含编排、运行时（`deerflow/runtime/`）、工具、沙箱、模型工厂、MCP、Skills、Memory 与配置模型。
2. **App**（`backend/app/`，导入前缀 `app.*`）：应用层代码，包含 FastAPI Gateway、IM 渠道集成（`channels/`）、长耗时 MCP 任务服务（`mcp_tasks/`）、定时调度器（`scheduler/`）与子代理批次编排（`subagent_batches/`）。
3. **`deerflow-extension-api`**（`backend/packages/extension-api/`，导入前缀 `deerflow_extension_api.*`）：宿主无关的插件扩展契约包，定义 `AgentScope`、`AgentBuildContext`、`Placement`、Provenance 等稳定接口，供第三方插件实现。

> **依赖规则**：`app` 可以导入 `deerflow`，但 `deerflow` 绝不能反向导入 `app`（由 `backend/tests/test_harness_boundary.py` 在 CI 中强制校验）。

## 3.2 核心组件详解

> **🏢 企业级建议**：Nginx 作为统一反向代理入口，生产环境建议在其前端再部署企业级 API 网关（如 Kong、Envoy、Apigee）以统一处理 SSO、WAF、限流与 DDoS 防护。

### 3.2.1 Gateway 嵌入式 Agent 运行时（Embedded Runtime）

在 DeerFlow 2.3 中，所有运行模式（本地 `make dev`、Docker、生产环境）都通过 **FastAPI Gateway（8001 端口）** 内部的嵌入式运行时执行 Agent，而无需额外维护独立进程。

**核心运行时组件（位于 `backend/packages/harness/deerflow/runtime/`）：**
- **`RunManager`**（`runtime/runs/manager.py`）：管理 Run 的完整生命周期、并发调度、取消与运行中人工输入控制（`input_control.py`）
- **`run_agent()`**（`runtime/runs/worker.py`）：在后台 worker 中装配并驱动 `make_lead_agent()` 执行状态图，处理 checkpointer 持久化与上下文隔离
- **`StreamBridge`**（`runtime/stream_bridge/`）：支持内存（`memory.py`）和 Redis（`redis.py`）两种后端的流式事件桥接，通过 SSE 推送逐块消息、有界 `values` 快照及带命名空间的 `stream_subgraphs` 事件（`values|<ns>`）
- **Checkpointer**（`runtime/checkpointer/`）：提供同步/异步 Checkpoint 持久化与缓存封装（`cached_saver.py`）

**核心职责：**
- Agent 创建与运行时配置解析
- Thread 状态与 Delta Checkpointing 管理
- 分层 `AgentMiddleware` 中间件链执行
- 工具调用编排与子代理（Sub-agent）委托
- LangGraph 兼容的 SSE 流式响应与按需 Skill 激活

**Agent 组装入口：**
```text
backend/packages/harness/deerflow/agents/lead_agent/agent.py:make_lead_agent
```

**`langgraph.json` 的定位（仅限工具链兼容）：**

仓库中仍保留 `backend/langgraph.json`：

```json
{
  "agent": {
    "type": "agent",
    "path": "deerflow.agents:make_lead_agent"
  }
}
```

需要注意：**`langgraph.json` 已不再是默认服务入口**，仅保留用于 LangGraph Studio 调试或第三方工具链兼容。标准启动脚本与 Docker 部署均直接运行 FastAPI Gateway 内的嵌入式运行时，并通过 Nginx 将 `/api/langgraph/*` 重写到 Gateway 的原生 `/api/*` 路由，从而保持对标准 `@langchain/langgraph-sdk` 客户端的无缝兼容。

### 3.2.2 Gateway API

FastAPI 应用（入口 `backend/app/gateway/app.py`，监听 `8001` 端口），同时承载**公共 REST API** 与 **LangGraph 兼容运行时路由**。

**核心路由划分（`backend/app/gateway/routers/`）：**

| 路由模块 | 端点前缀 | 职责 |
|----------|----------|------|
| `thread_runs.py` / `runs.py` | `/api/threads/{id}/runs`, `/api/runs/*` | LangGraph 兼容的 Run 创建、SSE 流式执行与无状态 Run |
| `threads.py` | `/api/threads/{id}` | Thread 状态与本地文件系统目录清理（`Paths.delete_thread_dir()`） |
| `models.py` | `/api/models` | 模型列表、详情与能力查询 |
| `agents.py` | `/api/agents` | 用户级自定义 Agent CRUD 与版本化导入导出 |
| `mcp.py` / `mcp_tasks.py` | `/api/mcp`, `/api/mcp-tasks` | MCP Server 配置、缓存重置与长耗时 MCP 任务管理 |
| `skills.py` / `skill_mutations.py` | `/api/skills` | Skills 发现、启用状态管理与安装变更 |
| `uploads.py` | `/api/threads/{id}/uploads` | 文件上传与文档转 Markdown（防路径遍历、原子替换） |
| `artifacts.py` | `/api/threads/{id}/artifacts` | 生成物（Artifacts）读取与下载 |
| `projects.py` / `project_documents.py` / `trash.py` | `/api/projects`, `/api/trash` | 项目空间、文档架（Document Shelf）与回收站管理 |
| `memory.py` | `/api/memory` | 全局与 Agent 级持久记忆管理 |
| `scheduled_tasks.py` | `/api/scheduled-tasks` | 定时任务管理（复用同一套 Gateway Run 生命周期） |
| `channels.py` | `/api/channels` | 飞书、Slack、Telegram、Discord、钉钉等 IM 渠道桥接 |
| `suggestions.py` | `/api/threads/{id}/suggestions` | 对话后续建议生成 |

### 3.2.3 Frontend

Next.js 16 / React 19 / TypeScript / Tailwind v4 应用，基于 `@langchain/langgraph-sdk` 和 TanStack Query 构建有状态对话界面。

```text
┌─────────────────────────────────────────────────────────────┐
│                Next.js 16 Frontend (Port 3000)              │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  ┌──────────────────────┐   ┌───────────────────────────┐   │
│  │   App Router (app/)  │   │     Core Logic (core/)    │   │
│  ├──────────────────────┤   ├───────────────────────────┤   │
│  │ • /workspace/chats/  │   │ • api/ (LangGraph Client) │   │
│  │   [thread_id]        │   │ • threads/ (Stream/State) │   │
│  │ • /workspace/agents/ │   │ • artifacts/ / todos/     │   │
│  │   [agent_name]       │   │ • skills/ / mcp/ / models │   │
│  │ • /workspace/        │   │ • memory/ / channels/     │   │
│  │   scheduled-tasks    │   │ • auth/ / i18n/           │   │
│  │ • /showcase/[id]     │   │                           │   │
│  └──────────┬───────────┘   └─────────────┬─────────────┘   │
│             └──────────────┬──────────────┘                 │
│                            ▼                                │
│  ┌───────────────────────────────────────────────────────┐  │
│  │       SSE 流式通信 (@langchain/langgraph-sdk)          │  │
│  │                                                       │  │
│  │  Nginx (/api/langgraph/*) → Gateway Embedded Runtime  │  │
│  │  → SSE (messages / values / task_* / artifacts)       │  │
│  │  → TanStack Query 状态同步 → React 组件渲染            │  │
│  └───────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

**默认接入配置：**

前端默认通过 Nginx 同源代理访问后端，无需单独配置端口：
- `NEXT_PUBLIC_LANGGRAPH_BASE_URL=/api/langgraph`
- `NEXT_PUBLIC_BACKEND_BASE_URL=`（留空，走同源 `/api/*`）

`core/threads/` 通过 `core/api/` 的 LangGraph SDK 客户端单例订阅 `/api/langgraph/threads/{thread_id}/runs/stream`（由 Nginx 重写至 Gateway 嵌入式运行时），将 SSE 事件（消息流、`values` 快照、`task_*` 子任务进度、artifact 变更）归一化并写入 TanStack Query 缓存。

## 3.3 Agent 架构详解

`make_lead_agent(config)` 在 Gateway 嵌入式运行时中组装完整的 Lead Agent，其外层由分层 `AgentMiddleware` 链包裹，内层驱动模型、工具与系统 Prompt：

```text
┌───────────────────────────────────────────────────────────────────┐
│                      make_lead_agent(config)                      │
└─────────────────────────────┬─────────────────────────────────────┘
                              │
                              ▼
┌───────────────────────────────────────────────────────────────────┐
│               Layered AgentMiddleware Stack                       │
│  ┌─────────────────────────────────────────────────────────────┐  │
│  │ [Index 0] RunInputAdmissionMiddleware (运行时输入准入)       │  │
│  │ [Layer 1] Outer Safety Wrappers                             │  │
│  │           InputSanitization / KnowledgeScope /              │  │
│  │           ToolOutputBudget / ToolResultSanitization / [PII] │  │
│  │ [Layer 2] Thread & Sandbox Hooks                            │  │
│  │           ThreadData / Uploads / Sandbox                    │  │
│  │ [Layer 3] Runtime Tail (LLM Retry, Receipts, Guardrails,    │  │
│  │           Audit, ReadBeforeWrite, ToolProgress, ToolError)  │  │
│  │ [Lead]    DynamicContext / SkillActivation / DurableContext │  │
│  │           Summarization / Todo / Memory / ViewImage /       │  │
│  │           DeferredToolFilter / LoopDetection / Budgets /    │  │
│  │           FinishReason Guards / Clarification               │  │
│  │ [Plugins] compose_with_extensions (Placement 锚点注入)      │  │
│  │ [Tail]    RunInputMiddleware (收尾与续跑决策)                │  │
│  └─────────────────────────────────────────────────────────────┘  │
└─────────────────────────────┬─────────────────────────────────────┘
                              │
                              ▼
┌───────────────────────────────────────────────────────────────────┐
│                            Agent Core                             │
│  ┌──────────────────┐  ┌──────────────────┐  ┌─────────────────┐  │
│  │      Model       │  │      Tools       │  │  System Prompt  │  │
│  │  (Model Factory  │  │ (Built-in +      │  │  (Static prefix │  │
│  │   + Fallbacks)   │  │  Configured +    │  │   + Dynamic     │  │
│  │                  │  │  MCP + Subagent) │  │   reminders)    │  │
│  └──────────────────┘  └──────────────────┘  └─────────────────┘  │
└───────────────────────────────────────────────────────────────────┘
```

## 3.4 ThreadState 与 DeltaThreadState

`ThreadState`（定义于 `backend/packages/harness/deerflow/agents/thread_state.py`）继承自 LangChain 的 `AgentState`，在 DeerFlow 2.3 中已扩展为包含 **21 个自有字段**（含 **12 个 Reducer 通道**与 `_ThreadDataChannel` 自定义通道）的完整状态模型，涵盖沙箱、工作目录、目标状态（`goal` / `goal_outcome`）、委托账本（`delegations`）、Skill 上下文（`skill_context`）、工具产物句柄（`tool_artifacts`）、任务笔记（`task_notes`）以及**去 Base64 化的纯元数据图片索引**（`viewed_images`，通过 `BlobRefData` 引用底层字节，避免 Checkpoint 膨胀）。

此外，针对长对话场景，DeerFlow 引入了 `DeltaThreadState`，将 `messages` 通道替换为基于 `merge_message_writes` 的 `DeltaChannel`，实现线性时间的增量 Checkpoint 折叠。完整 21 个字段定义、12 个 Reducer 及 `DeltaThreadState` 源码解析见第五章 **5.2 节**。

## 3.5 Sandbox 系统架构

> **⚠️ 注意**：`LocalSandboxProvider` 虽然本地开发零配置，但在多租户场景下直接执行宿主命令存在隔离风险。生产环境务必使用 `AioSandboxProvider`（Docker 容器）或 K8s Provisioner。

```text
┌───────────────────────────────────────────────────────────────────┐
│                        Sandbox Architecture                       │
└─────────────────────────────────┬─────────────────────────────────┘
                                  │
           ┌──────────────────────┼──────────────────────┐
           │                      │                      │
           ▼                      ▼                      ▼
┌───────────────────┐  ┌───────────────────┐  ┌─────────────────────┐
│   LocalSandbox    │  │    AioSandbox     │  │    Provisioner      │
│    Provider       │  │   (Docker 容器)    │  │    (K8s Pod: 8002)  │
│                   │  │                   │  │                     │
│ - 直接本地执行     │  │ - 容器级隔离       │  │ - K8s Pod 动态调度  │
│ - 单例零开销       │  │ - 虚拟路径挂载     │  │ - 按需创建/销毁     │
│ - 仅限开发/调试    │  │ - 资源与网络限制   │  │ - 多租户生产推荐    │
└───────────────────┘  └───────────────────┘  └─────────────────────┘
```

沙箱内通过虚拟路径映射屏蔽宿主机真实目录结构：

| 虚拟路径 | 宿主机物理路径 |
|----------|----------------|
| `/mnt/user-data/workspace` | `backend/.deer-flow/threads/{thread_id}/user-data/workspace` |
| `/mnt/user-data/uploads` | `backend/.deer-flow/threads/{thread_id}/user-data/uploads` |
| `/mnt/user-data/outputs` | `backend/.deer-flow/threads/{thread_id}/user-data/outputs` |
| `/mnt/skills` | `deer-flow/skills/` |

## 3.6 请求处理流程

一次完整的用户对话请求在 DeerFlow 2.3 中的流转路径如下：

```text
用户请求 (Browser / LangGraph SDK / IM Channel)
    │
    ▼
Nginx (Port 2026, Loopback by default)
    │
    ├─→ /api/langgraph/* ──(重写为 /api/*)──→ Gateway API (Port 8001)
    │                                            │
    │                                            ▼
    │                                   Embedded Agent Runtime
    │                                   (RunManager → run_agent() → StreamBridge)
    │                                            │
    │                                            ├─→ Layered AgentMiddleware Chain
    │                                            ├─→ Lazy Skill Activation & Durable Context
    │                                            ├─→ Model Factory (LLM + Fallbacks)
    │                                            ├─→ Tools (Builtin / Configured / MCP)
    │                                            ├─→ SubagentExecutor (后台子代理)
    │                                            └─→ SandboxProvider + Checkpointer
    │
    ├─→ /api/* ─────────────────────────────→ Gateway API (Port 8001)
    │                                            │
    │                                            ▼
    │                                      REST Routers
    │                                      (Models / Uploads / Projects / MCP / Skills)
    │
    └─→ /* ─────────────────────────────────→ Frontend (Port 3000, Next.js)
```

## 3.7 分层中间件架构概览

DeerFlow 2.3 全面基于 LangChain `AgentMiddleware` 构建中间件管道，不再使用早期的 18 中间件扁平列表；目前在 `backend/packages/harness/deerflow/agents/middlewares/` 下共有 **61 个 Python 模块、35+（实测 47 个）`AgentMiddleware` 类**。

在 `build_middlewares()`（`lead_agent/agent.py`）与 `_build_runtime_middlewares()`（`tool_error_handling_middleware.py`）中，中间件按严格的分层语义组装（列表中越靠前的元素，在 `wrap_*` 钩子中处于越外层；`after_model` / `after_agent` 则按注册逆序执行）：

| 层级 | 组装位置 | 代表中间件 | 核心职责 |
|------|----------|------------|----------|
| **Index 0：运行输入准入** | `stack.insert(0, ...)`（`compose_with_extensions` 之后） | `RunInputAdmissionMiddleware` | 在模型调用前投递运行中人工输入，并在 `after_model` 逆序末端二次检查转向（steer）信号 |
| **Layer 1：最外层安全与预算包装器** | `_build_runtime_middlewares` (`outer_wrappers`) | `InputSanitizationMiddleware`、`KnowledgeScopeMiddleware`、`ToolOutputBudgetMiddleware`、`ToolResultSanitizationMiddleware`、可选 `PiiRedactionMiddleware` | 统一中和用户输入与远程工具结果中的伪造框架标签；裁剪/落盘超大工具输出；可选 PII 脱敏（位于 Layer 1 最内层，确保脱敏在标签中和与预算落盘之前执行） |
| **Layer 2：线程与沙箱钩子** | `_build_runtime_middlewares` (`thread_hooks`) | `ThreadDataMiddleware`、`UploadsMiddleware`、`SandboxMiddleware` | 计算或懒初始化线程目录、注入上传文件列表、获取沙箱实例与 Skill 投影 |
| **Layer 3：运行时工具与容错链** | `_build_runtime_middlewares` (`tail`) | `DanglingToolCallMiddleware`、`LLMErrorHandlingMiddleware`、`ToolReceiptMiddleware`、`ArtifactResolutionMiddleware`、`GuardrailMiddleware`、`SandboxAuditMiddleware`、`ReadBeforeWriteMiddleware`、`HarnessGuardMiddleware`、`ToolProgressMiddleware`、`ToolErrorHandlingMiddleware`、`ArtifactCaptureMiddleware` | 修复悬空工具调用、LLM 重试与降级、工具收据签发、产物句柄解析、授权与护栏拦截、沙箱命令审计、先读后写门禁、工具进度追踪、工具异常兜底及产物捕获 |
| **Lead Agent 专属层** | `build_middlewares` | `DynamicContextMiddleware`、`SkillActivationMiddleware`、`DeferredToolPromotionAuditMiddleware`、`DurableContextMiddleware`、`DeerFlowSummarizationMiddleware`、`TodoMiddleware`、`TokenUsageMiddleware`、`TitleMiddleware`、`MemoryMiddleware`、`ViewImageMiddleware`、`ComputerObservationMiddleware`、`McpRoutingMiddleware`、`DeferredToolFilterMiddleware`、`ContextUsageMiddleware`、`SystemMessageCoalescingMiddleware`、`LoopDetectionMiddleware`、`SubagentLimitMiddleware`、`RunInputReplanMiddleware`、`TokenBudgetMiddleware`、`CompletedSubagentUsageMiddleware`、`ModelContentCompatibilityMiddleware`、`ContextBudgetMiddleware`、`TerminalResponseMiddleware`、`ModelLengthFinishReasonMiddleware`、`SafetyFinishReasonMiddleware`、`ComputerTakeoverMiddleware`、`ClarificationMiddleware` | 动态上下文注入（保持 System Prompt 静态以复用前缀缓存）、`/skill-name` 显式激活、持久上下文恢复、上下文压缩、计划模式、Token/上下文预算控制、延迟工具过滤、循环与并发子代理限制、安全/长度终止检测以及 `ask_clarification` 中断 |
| **插件扩展层** | `compose_with_extensions(...)` | 第三方插件通过 `deerflow-extension-api` 注册的中间件 | 根据 `Placement` 锚点（`MODEL_LOGICAL`、`MODEL_PHYSICAL`、`TOOL_VISIBLE`、`TOOL_RAW`、`STANDARD`）插入完整堆栈，并在合并后统一校验顺序不变量 |
| **尾部控制层** | `ClarificationMiddleware` 之后 | `RunInputMiddleware` | 管理 `manage_current_work` 工具可见性、拦截 `task` 工具等待并决定 `after_agent` 是否继续下一轮 |

> 完整的 `AgentMiddleware` 生命周期钩子、逐层组装源码追踪与扩展方式，请参阅第五章 **5.5 节**。

## 3.8 配置体系

DeerFlow 使用双配置文件，均位于仓库根目录（由 `*.example.*` 模板生成并被 `.gitignore` 忽略）：

### config.yaml
主配置文件，定义模型、工具、沙箱、摘要压缩、定时任务以及**仅运维可控的第三方插件**（`plugins:` 绝不放在可被 API 修改的 `extensions_config.json` 中，因为加载插件会触发代码导入）：

```yaml
models:
  - name: gpt-4
    display_name: GPT-4
    use: langchain_openai:ChatOpenAI
    model: gpt-4
    api_key: $OPENAI_API_KEY

sandbox:
  use: deerflow.community.aio_sandbox:AioSandboxProvider
  provisioner_url: https://...
```

### extensions_config.json
运行时可通过 Gateway API 动态编辑的扩展配置文件，管理 MCP Servers 与 Skills 启用状态：

```json
{
  "mcpServers": {
    "filesystem": {
      "enabled": true,
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
    }
  },
  "skills": {
    "pdf-processing": {
      "enabled": true
    }
  }
}
```

## 3.9 渐进式 Skill 加载的架构位置

DeerFlow 采用按需发现与激活机制（Progressive / Lazy Skill Loading），避免在系统 Prompt 中塞入所有 Skill 的完整指令：

- **基础 System Prompt 仅保留元数据**：仅注入已启用 Skill 的名称、描述与路径索引，保持 System Prompt 前缀高度稳定，利于 LLM Prefix Cache 命中。
- **显式斜杠激活（`SkillActivationMiddleware`）**：当用户以 `/skill-name` 开头发起请求时，`SkillActivationMiddleware` 在校验 `skill:activate` 权限后，确定性地将完整的 `SKILL.md` 注入当前轮次上下文。
- **按需读取与持久保留（`DurableContextMiddleware`）**：当 Agent 在运行中通过文件读取工具加载 `SKILL.md` 时，`DurableContextMiddleware` 会将已激活 Skill 的引用记录到 `ThreadState.skill_context`（最多保留最近 8 条引用），确保在触发上下文压缩（Summarization）后仍能感知已激活的技能。
- **沙箱投影（`SandboxMiddleware`）**：负责将允许访问的 `skills/public/` 与用户级 `skills/custom/` 投影到沙箱的 `/mnt/skills` 视图中。

## 3.10 本章小结

本章梳理了 DeerFlow `2.3.0-dev` 的核心系统架构：

1. **嵌入式运行时拓扑**：Nginx（`2026`，默认绑定 `127.0.0.1`）作为唯一入口，将 `/api/langgraph/*` 重写至 FastAPI Gateway（`8001`）内部的嵌入式 LangGraph 兼容运行时（`RunManager`、`run_agent()`、`StreamBridge`）；`langgraph.json` 仅保留用于工具链与 Studio 兼容。
2. **三包解耦边界**：后端清晰划分为 `harness`（核心框架）、`app`（Gateway / Channels / Scheduler / MCP Tasks / Subagent Batches）与 `deerflow-extension-api`（扩展契约），单向依赖由 CI 强制守护。
3. **状态与中间件分层**：`ThreadState`（21 字段）与 `DeltaThreadState` 支撑长对话增量持久化；35+ 个 `AgentMiddleware` 按安全包装、线程初始化、运行时容错、Lead 专属、插件锚点与运行输入控制分层编排。

> **📌 跨章节提示**：后续第六章至第十四章的部分示例若仍提及旧版端口或早期中间件数量，请以本章与第五章同步后的 DeerFlow `2.3.0-dev` 架构为准。

---

**下一步**：阅读第四章，熟悉 DeerFlow 的三包后端布局、目录结构与模块划分。
