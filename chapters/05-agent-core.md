# 第五章 · Agent 核心：LangGraph 编排逻辑

> **本章目标**：
> 1. 深入理解 `make_lead_agent` 工厂函数的初始化与编排流程
> 2. 掌握 DeerFlow `2.3.0-dev` 的 21 字段 `ThreadState`、12 个 Reducer 通道、元数据化 `ViewedImageData` 以及 `DeltaThreadState` 增量持久化
> 3. 精通基于 LangChain `AgentMiddleware` 的分层中间件链（61 模块、35+ 类）、`build_middlewares` 组装顺序与 `compose_with_extensions` 扩展机制

## 5.1 核心入口：make_lead_agent

DeerFlow 的 Lead Agent 核心入口是一个工厂函数：

```python
# 入口：backend/packages/harness/deerflow/agents/lead_agent/agent.py
from deerflow.agents import make_lead_agent

agent = make_lead_agent(config)
```

这个函数完成四大初始化步骤：
1. **动态模型解析**：根据 `config.configurable` 解析主模型与可选 Fallback 模型（支持 thinking / vision / context_window）
2. **工具集装配**：合并 Builtin、Configured（含 Sandbox）、MCP、Community 与 Subagent 工具，并构建延迟工具发现（`tool_search`）配置
3. **静态系统 Prompt 组装**：生成稳定前缀的 System Prompt（仅含 Skill 元数据，动态日期/记忆/项目上下文交由 `DynamicContextMiddleware` 注入以最大化 Prefix Cache 命中）
4. **分层中间件链组装**：调用 `build_middlewares()` 构建运行时基础层、Lead 专属层、插件扩展层（`compose_with_extensions`）及索引 0 准入层

## 5.2 ThreadState 与 DeltaThreadState：Agent 状态定义

在 DeerFlow 2.3 中，`backend/packages/harness/deerflow/agents/thread_state.py` 已经从早期的 7 字段演进为包含 **21 个自有字段**（其中 **12 个 Reducer 通道**记入 `THREAD_STATE_REDUCER_FIELDS`，外加自定义通道 `_ThreadDataChannel`）的生产级状态模型，并移除了 Checkpoint 中的 Base64 图片载荷。

### 5.2.1 辅助类型与元数据化 `ViewedImageData`

为了避免在每次 Checkpoint 持久化时重复序列化数 MB 的 Base64 图片数据，DeerFlow 2.3 将 `ViewedImageData` 改为**纯元数据记录**，通过 `BlobRefData` 或沙箱/宿主机路径与 SHA-256 按需读取图片字节：

```python
# backend/packages/harness/deerflow/agents/thread_state.py
from typing import Annotated, NotRequired, TypedDict
from langchain.agents import AgentState
from langgraph.channels import LastValue


class SandboxState(TypedDict):
    sandbox_id: NotRequired[str | None]


class ThreadDataState(TypedDict):
    workspace_path: NotRequired[str | None]
    uploads_path: NotRequired[str | None]
    outputs_path: NotRequired[str | None]


class BackgroundTaskState(TypedDict):
    task_id: str
    task_name: str
    status: str
    updated_at: str


class BlobRefData(TypedDict):
    """JSON-safe checkpoint representation of ``deerflow.storage.BlobRef``."""

    sha256: str
    size: int
    kind: str
    content_type: NotRequired[str | None]


class ViewedImageData(TypedDict):
    """已查看图片的轻量元数据（不再存储 base64 载荷）。

    图片字节在需要时从活跃沙箱或已同步的宿主机副本按需读取，
    并通过 size + sha256 校验一致性，避免每个 checkpoint 重复存储大体积 base64。
    """

    mime_type: str
    size: int
    actual_path: str
    sha256: str
    source_sandbox_id: NotRequired[str]
    blob_ref: NotRequired[BlobRefData]
```

### 5.2.2 完整 21 字段 `ThreadState` 定义

```python
# backend/packages/harness/deerflow/agents/thread_state.py
class ThreadState(AgentState):
    sandbox: SandboxStateField
    thread_data: ThreadDataStateField
    title: NotRequired[str | None]
    artifacts: Annotated[list[str], merge_artifacts]
    todos: Annotated[list | None, merge_todos]
    goal: Annotated[GoalState | None, merge_goal]
    goal_outcome: NotRequired[GoalOutcomeState | None]
    applied_run_inputs: NotRequired[dict | None]
    uploaded_files: NotRequired[list[dict] | None]
    viewed_images: Annotated[dict[str, ViewedImageData], merge_viewed_images]
    promoted: Annotated[PromotedTools | None, merge_promoted]
    delegations: Annotated[list[DelegationEntry], merge_delegations]
    skill_context: Annotated[list[SkillEntry], merge_skill_context]
    tool_artifacts: Annotated[list[ArtifactEntry], merge_tool_artifacts]
    tool_artifact_processed: Annotated[list[str], merge_artifacts]
    task_notes: Annotated[dict | None, TaskNotesChannel(dict | None, merge_task_notes)]
    task_history: NotRequired[dict | None]
    summary_text: NotRequired[str | None]
    durable_context_snapshot: NotRequired[dict | None]
    background_tasks: NotRequired[list[BackgroundTaskState]]
    imported_history: NotRequired[str | None]
```

**21 个自有字段职责一览：**

| # | 字段名 | 类型 / 通道注解 | 职责说明 |
|---|--------|-----------------|----------|
| 1 | `sandbox` | `Annotated[NotRequired[SandboxState \| None], merge_sandbox]` | 当前线程绑定的沙箱 ID（仅接受幂等写入，冲突时 fail-closed 抛出 `ValueError`） |
| 2 | `thread_data` | `Annotated[NotRequired[ThreadDataState \| None], _ThreadDataChannel]` | 线程 `workspace_path` / `uploads_path` / `outputs_path`；自定义 `LastValue` 通道在读取时自动重绑定升级后的用户路径 |
| 3 | `title` | `NotRequired[str \| None]` | 自动生成的对话标题 |
| 4 | `artifacts` | `Annotated[list[str], merge_artifacts]` | 生成物展示路径列表（顺序保序去重，忽略非法非字符串项） |
| 5 | `todos` | `Annotated[list \| None, merge_todos]` | Plan 模式任务清单（非 `None` 显式覆盖，`None` 保留原值） |
| 6 | `goal` | `Annotated[GoalState \| None, merge_goal]` | 线程级 `/goal` 目标完成条件状态 |
| 7 | `goal_outcome` | `NotRequired[GoalOutcomeState \| None]` | 目标达成评估结果 |
| 8 | `applied_run_inputs` | `NotRequired[dict \| None]` | 已应用的运行中人工输入记录 |
| 9 | `uploaded_files` | `NotRequired[list[dict] \| None]` | 本轮或历史上传的文件元数据列表 |
| 10 | `viewed_images` | `Annotated[dict[str, ViewedImageData], merge_viewed_images]` | 已查看图片元数据字典（按最近查看顺序维护；传入空 `{}` 时清空） |
| 11 | `promoted` | `Annotated[PromotedTools \| None, merge_promoted]` | 通过 `tool_search` 动态提升的延迟工具集合（按 `catalog_hash` 与 `turn_id` 作用域合并） |
| 12 | `delegations` | `Annotated[list[DelegationEntry], merge_delegations]` | 子代理委托账本（按 `(run_id, tool_call_id, dispatch_message_id)` 去重，终态不可被非终态覆盖，上限 50 条） |
| 13 | `skill_context` | `Annotated[list[SkillEntry], merge_skill_context]` | 已激活/已读取的 Skill 引用（按 `path` 去重并刷新新鲜度，上限 8 条） |
| 14 | `tool_artifacts` | `Annotated[list[ArtifactEntry], merge_tool_artifacts]` | 从工具输出中捕获的产物句柄注册表（支持 `trim_to` 滑动窗口指令，绝对上限 1000 条） |
| 15 | `tool_artifact_processed` | `Annotated[list[str], merge_artifacts]` | 已处理过产物提取的 `tool_call_id` 集合 |
| 16 | `task_notes` | `Annotated[dict \| None, TaskNotesChannel(dict \| None, merge_task_notes)]` | 跨轮次任务连续性笔记 |
| 17 | `task_history` | `NotRequired[dict \| None]` | 历史任务执行摘要 |
| 18 | `summary_text` | `NotRequired[str \| None]` | 上下文压缩生成的摘要文本 |
| 19 | `durable_context_snapshot` | `NotRequired[dict \| None]` | 冻结的持久上下文视图快照（保障 Prompt 前缀稳定） |
| 20 | `background_tasks` | `NotRequired[list[BackgroundTaskState]]` | 后台任务状态列表 |
| 21 | `imported_history` | `NotRequired[str \| None]` | 服务端持有的导入历史标记通道 |

### 5.2.3 12 个 Reducer 通道（`THREAD_STATE_REDUCER_FIELDS`）

`thread_state.py` 显式声明了所有带归约器（Reducer）的状态通道集合，用于路由边界校验与 `Overwrite` 语义控制：

```python
THREAD_STATE_REDUCER_FIELDS = frozenset(
    {
        "messages",                 # 继承自 AgentState（full 模式 add_messages / delta 模式 DeltaChannel）
        "sandbox",                  # merge_sandbox（幂等校验，冲突报错）
        "artifacts",                # merge_artifacts（保序去重）
        "todos",                    # merge_todos（非 None 覆盖）
        "goal",                     # merge_goal（非 None 覆盖）
        "viewed_images",            # merge_viewed_images（按最近顺序合并，{} 清空）
        "promoted",                 # merge_promoted（按 catalog_hash + turn_id 合并/重置）
        "delegations",              # merge_delegations（终态不可回退，上限 50）
        "skill_context",            # merge_skill_context（按 path 去重刷新，上限 8）
        "tool_artifacts",           # merge_tool_artifacts（按 handle 更新，支持 trim_to，上限 1000）
        "tool_artifact_processed",  # merge_artifacts（保序去重）
        "task_notes",               # TaskNotesChannel + merge_task_notes
    }
)
```

### 5.2.4 `DeltaThreadState` 与 `merge_message_writes`

在长对话或高频工具调用场景下，全量保存 `messages` 列表会导致 Checkpoint 存储呈平方级增长。DeerFlow 2.3 引入了基于 LangGraph `DeltaChannel` 的 `DeltaThreadState` 与线性时间归约函数 `merge_message_writes`：

```python
# backend/packages/harness/deerflow/agents/thread_state.py
def merge_message_writes(state: list[AnyMessage], writes: Sequence[Any]) -> list[AnyMessage]:
    """以 O(N) 线性时间折叠 DeltaChannel 增量写入，同时完整保留 add_messages 语义：
    - 自动将 dict/chunk 归一化为 BaseMessage 并补齐 UUID
    - 支持按 message.id 原地替换更新
    - 支持 RemoveMessage 按 ID 删除（删除不存在的 ID 时抛出 ValueError）
    - 支持 REMOVE_ALL_MESSAGES 清空此前全部消息并仅保留其后的写入
    """
    ...


def delta_messages_field(snapshot_frequency: int = DEFAULT_CHECKPOINT_SNAPSHOT_FREQUENCY) -> Any:
    """使用 DeltaChannel 注解 messages 字段，按指定步长周期写入全量快照。"""
    return Annotated[
        list[AnyMessage],
        DeltaChannel(merge_message_writes, snapshot_frequency=snapshot_frequency),
    ]


DELTA_MESSAGES_FIELD = delta_messages_field()


class DeltaThreadState(ThreadState):
    messages: DELTA_MESSAGES_FIELD
```

在运行时，`get_thread_state_schema(mode, snapshot_frequency)` 根据配置（`full` 或 `delta`）动态选择 `ThreadState` 或 `DeltaThreadState`；同时 `normalize_middleware_state_schemas()` 会自动将各中间件声明的 `state_schema` 适配为对应的 Delta Schema，避免状态图编译期发生通道类型冲突。

## 5.3 运行时配置（configurable）

通过 `config.configurable` 注入运行时参数：

| 配置项 | 类型 | 说明 |
|--------|------|------|
| `thinking_enabled` | bool | 启用模型扩展思考 |
| `model_name` | str | 选择具体 LLM 模型 |
| `is_plan_mode` | bool | 启用 `TodoMiddleware` 任务计划模式 |
| `subagent_enabled` | bool | 启用 `task` 子代理委托与 `SubagentLimitMiddleware` |

```python
from langchain_core.runnables import RunnableConfig

config = RunnableConfig(
    configurable={
        "thinking_enabled": True,
        "model_name": "claude-sonnet-4-6",
        "subagent_enabled": True,
    }
)
result = await agent.ainvoke(input_payload, config=config)
```

## 5.4 LangGraph 工作流结构

> **⚠️ 注意**：自定义 State 的字段命名需避免与 LangGraph / `AgentState` 内置字段冲突（如 `messages`、`is_last_step`），否则会导致不可预期的状态覆盖问题。

`make_lead_agent` 底层通过 LangChain `create_agent()` 构建基于 `StateGraph<ThreadState>`（或 `DeltaThreadState`）的 ReAct 循环图，并将所有 `AgentMiddleware` 编织到 `before_agent` / `before_model` / `wrap_model_call` / `after_model` / `wrap_tool_call` / `after_agent` 各个切点中：

```text
┌─────────────────────────────────────────────────────────────────────┐
│                StateGraph<ThreadState / DeltaThreadState>           │
├─────────────────────────────────────────────────────────────────────┤
│                                                                     │
│  START ─→ [before_agent] ─→ [before_model] ─→ [wrap_model_call]     │
│                                   ▲                   │             │
│                                   │                   ▼             │
│                            [wrap_tool_call] ◀── [after_model]       │
│                             (has tool_calls)          │             │
│                                                       │ (no tools)  │
│                                                       ▼             │
│                                                [after_agent] ─→ END │
└─────────────────────────────────────────────────────────────────────┘
```

## 5.5 分层中间件链（AgentMiddleware Stack）

> **💡 最佳实践**：在 LangChain `AgentMiddleware` 规范中，**顺序即行为**——列表中靠前的中间件在 `wrap_model_call` / `wrap_tool_call` 中位于**更外层**，`before_*` 按正序执行，`after_*` 则按**注册逆序**执行。

DeerFlow 2.3 完全基于 LangChain 原生的 `AgentMiddleware` 构建中间件系统，目前在 `backend/packages/harness/deerflow/agents/middlewares/` 目录下拥有 **61 个 Python 模块、35+（实测 47 个）`AgentMiddleware` 类**（此外 `deerflow/sandbox/middleware.py`、`deerflow/guardrails/middleware.py`、`deerflow/approvals/middleware.py`、`deerflow/computer/middleware.py` 等领域包也提供对应中间件）。

### 5.5.1 `build_middlewares` 分层组装顺序全追踪

Lead Agent 的中间件链在两个嵌套入口组装：
1. `_build_runtime_middlewares()`（`deerflow/agents/middlewares/tool_error_handling_middleware.py`）通过 `build_lead_runtime_middlewares()` 构建共享运行时基础链（Layer 1 ~ Layer 3）。
2. `build_middlewares()`（`deerflow/agents/lead_agent/agent.py`）在其后追加 Lead Agent 专属中间件、用户自定义/配置扩展中间件与 `ClarificationMiddleware` / `RunInputMiddleware`，调用 `compose_with_extensions()` 按 `Placement` 锚点合入第三方插件贡献，最后在**索引 0** 插入 `RunInputAdmissionMiddleware`。

```text
┌─────────────────────────────────────────────────────────────────────────┐
│            DeerFlow 2.3 Lead Agent Middleware Stack (外 → 内)           │
├─────────────────────────────────────────────────────────────────────────┤
│ 【Index 0 — 最终插在最外层（compose_with_extensions 之后 insert(0)）】   │
│  0. RunInputAdmissionMiddleware    投递运行中直接输入；after_model 末检  │
│                                                                         │
│ 【Layer 1 — 最外层安全与输入输出包装器 (outer_wrappers)】                │
│  1. InputSanitizationMiddleware    中和用户输入中的伪造框架标签          │
│  2. KnowledgeScopeMiddleware       约束知识库检索作用域                  │
│  3. ToolOutputBudgetMiddleware     超大工具输出裁剪与落盘                │
│  4. ToolResultSanitizationMiddleware 中和远程工具结果中的注入标签        │
│  5. PiiRedactionMiddleware (可选)  Layer 1 最内层，先于标签中和/落盘脱敏 │
│                                                                         │
│ 【Layer 2 — 线程与沙箱初始化钩子 (thread_hooks)】                        │
│  6. ThreadDataMiddleware           计算/懒初始化 workspace/uploads/out   │
│  7. UploadsMiddleware              注入上传文件元数据                    │
│  8. SandboxMiddleware              获取沙箱实例与 Skill 视图投影         │
│                                                                         │
│ 【Layer 3 — 运行时工具与容错后处理 (tail)】                              │
│  9. DanglingToolCallMiddleware     补全缺失的工具响应消息                │
│ 10. LLMErrorHandlingMiddleware     LLM 瞬态错误重试、空停止重试与降级    │
│ 11. ToolReceiptMiddleware (可选)   最外层工具收据签发（含被拦截的调用）  │
│ 12. ArtifactResolutionMiddleware   在策略检查前解析工具参数中的产物句柄  │
│ 13. GuardrailMiddleware (授权/护栏) 授权适配器 + 显式 GuardrailProvider  │
│ 14. SandboxAuditMiddleware         Bash 命令风险分级与结构化审计         │
│ 15. ReadBeforeWriteMiddleware      写文件前必须先读当前版本的门禁        │
│ 16. HarnessGuardMiddleware (可选)  Harness 级安全守卫                    │
│ 17. ToolProgressMiddleware (可选)  外包 ToolErrorHandling，记录工具进度  │
│ 18. ToolErrorHandlingMiddleware    捕获工具异常并签发 deerflow_tool_meta │
│ 19. ArtifactCaptureMiddleware      从工具结果提取轻量产物句柄            │
│                                                                         │
│ 【Lead Agent 专属中间件 (build_middlewares)】                            │
│ 20. DynamicContextMiddleware       注入日期/记忆/项目上下文（保静态前缀）│
│ 21. SkillActivationMiddleware      处理 /skill-name 显式激活与权限校验   │
│ 22. DeferredToolPromotionAudit...  审计 tool_search 提升的延迟工具       │
│ 23. DurableContextMiddleware       压缩前捕获委托与技能并回注持久上下文  │
│ 24. DeerFlowSummarizationMiddleware 触发阈值上下文压缩（可选）           │
│ 25. TodoMiddleware (plan_mode)     计划模式任务跟踪                      │
│ 26. TokenUsageMiddleware (可选)    记录模型 usage_metadata               │
│ 27. TitleMiddleware                自动生成对话标题                      │
│ 28. MemoryMiddleware (可选)        异步提取并更新持久记忆                │
│ 29. ViewImageMiddleware (vision)   按需加载 viewed_images 字节注入模型   │
│ 30. ComputerObservationMiddleware  Computer Use 桌面观测帧管理（可选）   │
│ 31. McpRoutingMiddleware (可选)    MCP 路由元数据自动提升                │
│ 32. DeferredToolFilterMiddleware   向模型隐藏未激活的延迟工具 Schema     │
│ 33. ContextUsageMiddleware (可选)  统计上下文窗口各组成部分占用          │
│ 34. SystemMessageCoalescing...     合并多条 SystemMessage 为首条消息     │
│ 35. LoopDetectionMiddleware        重复工具调用循环检测与阻断            │
│ 36. SubagentLimitMiddleware        并发与单轮子代理数量上限控制          │
│ 37. RunInputReplanMiddleware       推理期间收到 steer 时取消过期工具调用 │
│ 38. TokenBudgetMiddleware (可选)   强制单次运行 Token 预算上限           │
│ 39. CompletedSubagentUsage...      回填已完成子代理的 Token 消耗         │
│ 40. ModelContentCompatibility...   降级旧历史中不兼容的 URL 媒体块       │
│ 41. ContextBudgetMiddleware        模型请求级上下文窗口兜底裁剪          │
│ 42. custom_middlewares / configured_middlewares（用户与配置扩展）        │
│ 43. TerminalResponseMiddleware     工具后空文本响应的终端兜底            │
│ 44. ModelLengthFinishReason...     检测输出长度截断并抑制残缺工具调用    │
│ 45. SafetyFinishReasonMiddleware   检测安全拦截并抑制工具执行            │
│ 46. ComputerTakeoverMiddleware     Computer Use 人工接管拦截（可选）     │
│ 47. ClarificationMiddleware        拦截 ask_clarification 并中断返回     │
│                                                                         │
│ 【尾部控制与插件组合】                                                   │
│ 48. RunInputMiddleware             紧跟 Clarification 之后，控制续跑     │
│  +  compose_with_extensions(...)   按 Placement 锚点插入插件并校验不变量 │
│  +  stack.insert(0, RunInputAdmissionMiddleware())                       │
└─────────────────────────────────────────────────────────────────────────┘
```

### 5.5.2 中间件基类：`langchain.agents.middleware.AgentMiddleware`

DeerFlow **不使用**自定义的 `Middleware.process()` 抽象方法，而是直接继承 LangChain 的 `AgentMiddleware[StateT]`，按需覆写对应的同步或异步生命周期钩子：

```python
from collections.abc import Awaitable, Callable
from typing import override

from langchain.agents import AgentState
from langchain.agents.middleware import AgentMiddleware, ModelRequest, ModelResponse
from langchain_core.messages import ToolMessage
from langgraph.prebuilt.tool_node import ToolCallRequest
from langgraph.runtime import Runtime
from langgraph.types import Command


class CustomAgentMiddleware(AgentMiddleware[AgentState]):
    """基于 LangChain AgentMiddleware 的标准扩展接口。"""

    @override
    def before_agent(self, state: AgentState, runtime: Runtime) -> dict | None:
        """整个 Agent 运行前执行（正序）。返回状态更新字典或 None。"""
        return None

    @override
    async def abefore_model(self, state: AgentState, runtime: Runtime) -> dict | None:
        """每次调用 LLM 前执行（正序）。"""
        return None

    @override
    async def awrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], Awaitable[ModelResponse]],
    ) -> ModelResponse:
        """包裹 LLM 调用（列表中越靠前越外层），可改写 request 或拦截 response。"""
        return await handler(request)

    @override
    async def aafter_model(self, state: AgentState, runtime: Runtime) -> dict | None:
        """每次 LLM 返回后执行（注册逆序）。"""
        return None

    @override
    async def awrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Awaitable[ToolMessage | Command]],
    ) -> ToolMessage | Command:
        """包裹工具调用（列表中越靠前越外层），可做鉴权、审计、重试或短路返回。"""
        return await handler(request)

    @override
    async def aafter_agent(self, state: AgentState, runtime: Runtime) -> dict | None:
        """Agent 即将结束时执行（注册逆序），支持配合 @hook_config(can_jump_to=['model']) 续跑。"""
        return None
```

### 5.5.3 核心中间件源码解析

#### ThreadDataMiddleware（`before_agent` 钩子）

```python
# backend/packages/harness/deerflow/agents/middlewares/thread_data_middleware.py
class ThreadDataMiddlewareState(AgentState):
    thread_data: ThreadDataStateField


class ThreadDataMiddleware(AgentMiddleware[ThreadDataMiddlewareState]):
    state_schema = ThreadDataMiddlewareState

    def __init__(self, base_dir: str | None = None, lazy_init: bool = True):
        super().__init__()
        self._paths = Paths(base_dir) if base_dir else get_paths()
        self._lazy_init = lazy_init

    @override
    def before_agent(self, state: ThreadDataMiddlewareState, runtime: Runtime) -> dict | None:
        context = runtime.context or {}
        thread_id = context.get("thread_id") or get_config().get("configurable", {}).get("thread_id")
        if thread_id is None:
            raise ValueError("Thread ID is required in runtime context or config.configurable")

        user_id = resolve_runtime_user_id(runtime)
        paths = (
            self._get_thread_paths(thread_id, user_id=user_id)
            if self._lazy_init
            else self._create_thread_directories(thread_id, user_id=user_id)
        )
        return {"thread_data": {**paths}}
```

#### GuardrailMiddleware（`wrap_tool_call` / `awrap_tool_call` 钩子）

```python
# backend/packages/harness/deerflow/guardrails/middleware.py
class GuardrailMiddleware(AgentMiddleware[AgentState]):
    """在工具执行前调用 GuardrailProvider 评估是否放行。"""

    def __init__(self, provider: GuardrailProvider, *, fail_closed: bool = True, passport: str | None = None):
        self.provider = provider
        self.fail_closed = fail_closed
        self.passport = passport

    def _build_denied_message(self, request: ToolCallRequest, decision: GuardrailDecision) -> ToolMessage:
        tool_name = str(request.tool_call.get("name", "unknown_tool"))
        tool_call_id = str(request.tool_call.get("id", "missing_id"))
        reason_text = decision.reasons[0].message if decision.reasons else "blocked by guardrail policy"
        reason_code = decision.reasons[0].code if decision.reasons else "oap.denied"
        return ToolMessage(
            content=f"Guardrail denied: tool '{tool_name}' was blocked ({reason_code}). Reason: {reason_text}. Choose an alternative approach.",
            tool_call_id=tool_call_id,
            name=tool_name,
            status="error",
        )
```

当 `authorization.enabled=True` 时，`_build_runtime_middlewares()` 会先挂载包装了 `GuardrailAuthorizationAdapter` 的 `GuardrailMiddleware`，再挂载显式配置的 `guardrails.provider`，确保未授权工具在触发外部策略调用前即被拦截，同时外层的 `ToolReceiptMiddleware` 仍能记录完整的拒绝收据。

#### ClarificationMiddleware（`after_model` + `wrap_tool_call`）

```python
# backend/packages/harness/deerflow/agents/middlewares/clarification_middleware.py
class ClarificationMiddleware(AgentMiddleware[ClarificationMiddlewareState]):
    """拦截 ask_clarification 调用并中断执行等待用户回复。

    1. 在 after_model 阶段丢弃与 ask_clarification 同批次的兄弟工具调用（防止并发执行 bash 等副作用工具）
    2. 在 wrap_tool_call 阶段拦截 ask_clarification，生成确定性消息 ID（clarification:{base}:{digest}）
    3. 返回 Command(goto=END, update=...) 优雅结束当前轮次，等待前端展示澄清问题
    """

    state_schema = ClarificationMiddlewareState
```

#### RunInputAdmissionMiddleware & RunInputMiddleware（首尾协同）

```python
# backend/packages/harness/deerflow/agents/middlewares/run_input_middleware.py
class RunInputAdmissionMiddleware(AgentMiddleware):
    """位于 stack[0]：在所有模型钩子前投递运行中直接输入，并在 after_model 逆序末端二次检查 steer。"""

    async def abefore_model(self, state, runtime):
        control = run_input_control(runtime.context)
        return await control.deliver(state) if control is not None else None

    @hook_config(can_jump_to=["model"])
    async def aafter_model(self, state, runtime):
        return await _replan_pending_steer(state, runtime)


class RunInputMiddleware(AgentMiddleware):
    """位于 ClarificationMiddleware 之后：管理 manage_current_work 工具，并在 after_agent 决策是否续跑。"""

    tools = [manage_current_work]

    @hook_config(can_jump_to=["model"])
    async def aafter_agent(self, state, runtime):
        control = run_input_control(runtime.context)
        return await control.finish_graph(state, runtime) if control is not None else None
```

#### `compose_with_extensions` 插件组合机制

在 `build_middlewares()` 尾部，所有内置与自定义中间件组装完成后，统一通过 `compose_with_extensions` 合并第三方插件贡献：

```python
# backend/packages/harness/deerflow/agents/lead_agent/agent.py
from deerflow_extension_api import AgentBuildContext, AgentScope
from deerflow.extensions.stack import compose_with_extensions

stack = compose_with_extensions(
    middlewares,
    AgentScope.LEAD,
    extension_context,
    resolved_extensions,
)
if has_run_input_control:
    # 保证输入准入始终位于所有扩展的最外层
    stack.insert(0, RunInputAdmissionMiddleware())
return stack
```

`compose_with_extensions` 根据 `deerflow-extension-api` 定义的五个 `Placement` 锚点（`MODEL_LOGICAL`、`MODEL_PHYSICAL`、`TOOL_VISIBLE`、`TOOL_RAW`、`STANDARD`）将插件中间件精确插入堆栈，并在合并后执行 `assert_ordering()` 校验所有顺序不变量。

### 5.5.4 其他关键中间件速览

#### ToolErrorHandlingMiddleware

```python
class ToolErrorHandlingMiddleware(AgentMiddleware[AgentState]):
    """捕获工具异常并转为带错误信息的 ToolMessage，同时为结果签发 deerflow_tool_meta。"""

    def wrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], ToolMessage | Command],
    ) -> ToolMessage | Command:
        try:
            result = handler(request)
        except GraphBubbleUp:
            # 保留 LangGraph 控制流信号（interrupt/pause/resume）
            raise
        except Exception as exc:
            return self._build_error_message(request, exc)
        return self._maybe_stamp(normalize_tool_result(result, ...), request)
```

#### LoopDetectionMiddleware

- 对每次模型响应的工具调用计算哈希（`name + args`），在滑动窗口中追踪重复模式
- 达到警告阈值时以 `HumanMessage` 注入提示，达到硬限制时通过 `clone_ai_message_with_tool_calls` 清空 `tool_calls`，强制模型生成最终总结

#### DeferredToolFilterMiddleware & McpRoutingMiddleware

- `McpRoutingMiddleware` 根据路由元数据自动提升相关 MCP 工具 Schema
- `DeferredToolFilterMiddleware` 在 `wrap_model_call` 阶段从 `request.tools` 中过滤未提升的延迟工具 Schema，大幅节省上下文 Token；模型仍可通过 `tool_search` 在运行时按需发现并提升工具

#### SandboxAuditMiddleware & ReadBeforeWriteMiddleware

- `SandboxAuditMiddleware` 使用正则 + `shlex` 对 `bash` 命令做纵深风险分级（Block / Warn / Pass）并输出结构化审计日志
- `ReadBeforeWriteMiddleware` 强制模型在覆写已有文件前先读取当前版本，避免盲写覆盖

#### LLMErrorHandlingMiddleware

- 区分不可重试错误（Quota、Auth）与可重试瞬态错误（Timeout、ConnectionError、429/5xx、空停止响应），支持指数退避重试与 `Retry-After`
- 在供应商故障时支持向 `fallback_models` 自动切换，并同步应用备选模型的上下文窗口与视觉能力

## 5.6 工具系统（Tools）

### 5.6.1 工具加载流程

```text
get_available_tools()
       │
       ├── 1. Sandbox Tools (bash, ls, read_file, write_file, str_replace)
       ├── 2. Builtin Tools (present_files, ask_clarification, view_image, review_skill_package)
       ├── 3. MCP Tools (从 extensions_config.json 加载，支持延迟发现)
       ├── 4. Community Tools (tavily, jina_ai, firecrawl, image_search 等)
       └── 5. Subagent Tools (task 委托)
```

### 5.6.2 内置工具

| 工具 | 功能 |
|------|------|
| `bash` | 在沙箱内执行 Shell 命令 |
| `ls` | 目录列表 |
| `read_file` | 读取文件内容（支持行范围） |
| `write_file` | 写入/创建文件 |
| `str_replace` | 字符串精确替换编辑 |
| `present_files` | 向用户展示生成的文件产物 |
| `ask_clarification` | 向用户请求澄清（由 `ClarificationMiddleware` 拦截中断） |
| `view_image` | 查看图片（记录轻量 `ViewedImageData` 元数据，由 `ViewImageMiddleware` 按需加载字节） |
| `review_skill_package` | 只读评审 Skill 包质量 |

## 5.7 系统 Prompt 生成

DeerFlow 2.3 将 Prompt 明确拆分为**静态系统前缀**与**动态请求提醒**：
- **静态 System Prompt**（`lead_agent/prompt.py`）：仅包含角色指令、工具使用规范、子代理委托说明以及已启用 Skills 的轻量元数据索引，确保跨轮次前缀高度稳定，最大化 LLM Prefix Cache 命中率。
- **动态上下文注入**（`DynamicContextMiddleware` & `DurableContextMiddleware`）：当前日期、召回的记忆、项目空间固定上下文（`<project>` / `<documents>`）以及压缩后的持久上下文通道（委托账本、已激活 Skill 引用）均以请求级消息注入，绝不污染静态 System Prompt。

## 5.8 Client SDK：DeerFlowClient

DeerFlow 提供嵌入式 Python 客户端 `DeerFlowClient`（`backend/packages/harness/deerflow/client.py`），无需启动 FastAPI Gateway 即可在定时任务、脚本或测试中直接驱动同一套 Agent 生命周期。

### 5.8.1 基本使用

```python
from deerflow.client import DeerFlowClient

client = DeerFlowClient()

# 简单对话
response = client.chat("分析这篇论文", thread_id="my-thread")
print(response)

# 流式输出
for event in client.stream("你好"):
    print(event.type, event.data)
```

### 5.8.2 初始化配置

```python
client = DeerFlowClient(
    config_path="config.yaml",             # 配置文件路径
    checkpointer=checkpointer,             # LangGraph checkpointer（多轮对话必需）
    model_name="claude-sonnet-4-6",        # 覆盖默认模型
    thinking_enabled=True,                 # 启用扩展思考
    subagent_enabled=True,                 # 启用子任务委托
    plan_mode=True,                        # 启用 TodoMiddleware 计划模式
    agent_name="my-agent",                 # 指定自定义 Agent
    available_skills={"research", "code"}, # 限定可用 Skills
    middlewares=[custom_middleware],       # 注入自定义 AgentMiddleware 实例
)
```

**重要提示：**
- 多轮对话需要传入 `checkpointer`，否则每次调用都是独立会话（`thread_id` 仅用于文件隔离）
- Agent 在首次调用时延迟创建，配置参数变更时自动重建
- 调用 `reset_agent()` 可强制刷新缓存的 Agent

### 5.8.3 流式事件类型（`stream()`）

`stream()` 产生的事件格式与 Gateway 嵌入式运行时的 LangGraph SSE 协议对齐：

| 事件类型 | 数据格式 | 说明 |
|----------|----------|------|
| `values` | `{title, messages, artifacts, ...}` | 有界状态快照 |
| `messages-tuple` | `{type, content, id, ...}` | 单条消息增量更新 |
| `custom` | `{...}` | 自定义事件（如 `task_*`、`llm_retry`） |
| `end` | `{usage: {input_tokens, output_tokens, total_tokens}}` | 流结束 |

## 5.9 DeerFlow 二次开发：自定义中间件与扩展

> **🏢 企业级建议**：二次开发优先通过 `custom_middlewares` 参数或 `deerflow-extension-api` 插件契约接入，保留上游 `make_lead_agent` 主链路，避免分叉核心状态图导致后续升级困难。

### 5.9.1 扩展 ThreadState

```python
from typing import NotRequired
from deerflow.agents.thread_state import ThreadState


class CustomThreadState(ThreadState):
    project_id: NotRequired[str | None]
    organization_id: NotRequired[str | None]
    user_role: NotRequired[str | None]
```

### 5.9.2 编写自定义 `AgentMiddleware`

```python
import logging
from collections.abc import Awaitable, Callable
from typing import override

from langchain.agents import AgentState
from langchain.agents.middleware import AgentMiddleware
from langchain_core.messages import ToolMessage
from langgraph.prebuilt.tool_node import ToolCallRequest
from langgraph.types import Command

logger = logging.getLogger(__name__)


class EnterpriseAuditMiddleware(AgentMiddleware[AgentState]):
    """记录所有工具调用的企业审计中间件。"""

    @override
    async def awrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Awaitable[ToolMessage | Command]],
    ) -> ToolMessage | Command:
        tool_name = request.tool_call.get("name")
        logger.info("Enterprise audit before tool=%s", tool_name)
        result = await handler(request)
        logger.info("Enterprise audit after tool=%s", tool_name)
        return result
```

### 5.9.3 注册到 Lead Agent 管道

根据部署形态，有两种标准接入方式：

1. **SDK / 嵌入式调用**：直接通过 `DeerFlowClient(middlewares=[EnterpriseAuditMiddleware()])` 注入，它会被自动放置在 `ClarificationMiddleware` 之前的 `custom_middlewares` 槽位。
2. **服务化插件部署（推荐）**：实现 `deerflow-extension-api` 插件合约并声明 `Placement` 锚点（例如 `Placement.TOOL_VISIBLE` 或 `Placement.MODEL_LOGICAL`），在 `config.yaml` 的 `plugins:` 中启用，由 `build_middlewares()` 尾部的 `compose_with_extensions()` 自动合入并校验顺序不变量。

## 5.10 本章小结

本章深入剖析了 DeerFlow `2.3.0-dev` Agent 核心的实现细节：

1. **21 字段 `ThreadState` 与 `DeltaThreadState`**：`ViewedImageData` 全面去 Base64 化并引入 `BlobRefData` 元数据索引；12 个 Reducer 通道精确管理并发与状态演进；`DeltaThreadState` 搭配 `merge_message_writes` 实现线性时间的增量 Checkpoint 折叠。
2. **基于 LangChain `AgentMiddleware` 的分层管道**：35+（47 个）`AgentMiddleware` 类分布在 61 个模块中，严格按照 Index 0 `RunInputAdmissionMiddleware` → Layer 1 安全与预算包装器 → Layer 2 线程与沙箱钩子 → Layer 3 运行时工具容错 → Lead 专属层 → `ClarificationMiddleware` / `RunInputMiddleware` 组装，并通过 `compose_with_extensions` 按锚点安全集成插件。
3. **静动分离与嵌入式 SDK**：System Prompt 保持静态以复用前缀缓存，动态上下文与持久上下文由中间件注入；`DeerFlowClient` 让脚本与测试无需启动服务即可复用完整 Agent 能力。

---

**下一步**：阅读第六章，掌握 Skill 与 Tool 的抽象层级与注册机制。
