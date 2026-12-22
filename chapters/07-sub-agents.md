# 第七章 · Sub-Agent 子代理体系

> **本章目标**：
> 1. 掌握 `SubagentConfig`、内置 Sub-Agent 配置与 `SubagentResult` 状态结构
> 2. 理解隔离 asyncio 事件循环与 `SubagentExecutionCapacity` FIFO 准入控制
> 3. 掌握结构化状态契约（`status_contract.py`）与父侧确定性验收（`acceptance_checks.py`）
> 4. 理解 SQL 持久化 `batch_task` DAG、可撤销 `BatchContinuations` 与后台协调工作器（`CoordinationWorkers` / `coordinator_agent.py`）

## 7.1 设计理念

DeerFlow 的 Sub-Agent 体系是「分而治之」思想的工程落地。

**为什么需要 Sub-Agent？**

单一 Agent 在处理复杂任务时存在明显瓶颈：
- 上下文窗口受限，大量探索日志、搜索结果或命令输出会迅速稀释主线程推理上下文
- 任务职责耦合，不同子任务所需的工具权限、模型与系统提示词存在冲突
- 串行执行耗时较长，无法同时推进彼此独立的调研或处理分支

Sub-Agent 带来的核心优势：
- **上下文隔离**：每个子代理运行在独立的对话上下文中，仅向父 Agent 返回结构化结果与证据摘要
- **工具与技能裁剪**：通过白名单/黑名单精确控制工具集与技能范围，默认禁止嵌套委派
- **可控并发与准入**：通过进程级异步准入控制器与超时/预算护栏防止资源耗尽
- **可持久化的长任务编排**：支持基于 SQL 的 `batch_task` 依赖图（DAG）以及崩溃可恢复的后台协调工作器

## 7.2 Sub-Agent 配置与类型

### 7.2.1 SubagentConfig 配置定义

每个 Sub-Agent 通过 `SubagentConfig`（位于 `backend/packages/harness/deerflow/subagents/config.py`）定义其元数据、权限边界与运行预算：

```python
from dataclasses import dataclass, field
from deerflow.config.prompt_overlay import PromptOverlay

@dataclass
class SubagentConfig:
    """Configuration for a subagent."""

    name: str                                    # 唯一标识符
    description: str                             # 委派时机说明（供主 Agent 决策）
    system_prompt: str | None = None             # 系统提示词
    tools: list[str] | None = None               # 允许使用的工具白名单（None 表示继承父 Agent 全部工具）
    disallowed_tools: list[str] | None = field(
        default_factory=lambda: ["task"]         # 禁止使用的工具黑名单（默认禁止 task 防止嵌套）
    )
    skills: list[str] | None = None              # 技能白名单（None 继承父策略，[] 禁用全部技能）
    model: str = "inherit"                       # 模型选择，"inherit" 继承父 Agent 模型
    thinking_enabled: bool | None = None         # 是否开启推理思考模式
    reasoning_effort: str | None = None          # 模型推理力度覆写
    max_turns: int = 50                          # 最大代理轮数（由 turn_budget.py 换算为 LangGraph recursion_limit）
    timeout_seconds: int = 900                   # 裸回退超时上限（内置子代理默认受全局 subagents.timeout_seconds=1800 约束）
    prompt_overlay: PromptOverlay = field(default_factory=PromptOverlay)
```

关键语义说明：
- **`tools` 与 `disallowed_tools`**：先按 `tools` 白名单过滤，再按 `disallowed_tools` 黑名单剔除，黑名单优先级更高。
- **`skills`**：由 `resolve_subagent_skills()` 解析；为 `None` 时继承父 Agent 的可用技能列表，为 `[]` 时关闭全部技能，非空列表则独立应用（仍受宿主技能授权策略约束）。
- **`max_turns`**：表示模型调用及其工具执行的完整轮数，而非直接透传为 LangGraph super-step；运行时由 `turn_budget.py` 中的 `resolve_recursion_limit()` 结合中间件链换算为 `recursion_limit`。
- **全局与单代理覆写**：`config.yaml` 中的 `subagents` 段（`SubagentsAppConfig`，位于 `backend/packages/harness/deerflow/config/subagents_config.py`）支持配置全局 `timeout_seconds`（默认 `1800` 秒）、`max_turns`、`max_total_per_run`（默认 `6`，范围 `1-50`）、`token_budget`（开启自动摘要时默认 1M，未开启时默认 2M），以及通过 `subagents.agents.<name>` 覆写单个子代理或通过 `subagents.custom_agents.<name>` 声明自定义子代理。

### 7.2.2 任务状态机

Sub-Agent 的执行状态由 `SubagentStatus`（位于 `backend/packages/harness/deerflow/subagents/executor.py`）表示：

```python
from enum import Enum

class SubagentStatus(Enum):
    """Status of a subagent execution."""

    PENDING = "pending"         # 已登记，等待准入槽位
    RUNNING = "running"         # 已获槽位，执行中
    COMPLETED = "completed"     # 已完成（含命中护栏上限但产出可用部分结果的情况）
    FAILED = "failed"           # 执行失败（含准入拒绝或无可用输出的上限终止）
    CANCELLED = "cancelled"     # 已取消
    TIMED_OUT = "timed_out"     # 执行超时

    @property
    def is_terminal(self) -> bool:
        return self in {
            type(self).COMPLETED,
            type(self).FAILED,
            type(self).CANCELLED,
            type(self).TIMED_OUT,
        }
```

状态流转如下：

```text
PENDING ──→ RUNNING ──→ COMPLETED
               │
               ├──→ FAILED     (异常 / 准入拒绝 / 队列超时 / 无产出的护栏上限)
               ├──→ CANCELLED  (协作取消)
               └──→ TIMED_OUT  (执行超时)
```

### 7.2.3 SubagentResult 执行结果结构

在 DeerFlow 2.3.0-dev 中，`SubagentResult`（位于 `backend/packages/harness/deerflow/subagents/executor.py`）将服务端唯一执行 ID 与上游模型提供商的调用 ID 解耦，并记录护栏停止原因、准入失败、模型提供商故障与工具执行回执等完整运行时证据：

```python
from dataclasses import dataclass, field
from datetime import datetime
import threading
from typing import Any

@dataclass
class SubagentResult:
    """Result of a subagent execution."""

    task_id: str                                # 服务端生成的执行唯一标识（execute_async 中为 UUID execution_id）
    trace_id: str                               # 分布式追踪 ID，关联父 Agent 与子代理日志
    status: SubagentStatus                      # 当前执行状态
    external_task_id: str | None = field(default=None, kw_only=True)  # 可选的外部关联 ID（如 provider tool_call_id）
    result: str | None = None                   # 最终结果文本（成功或有可用部分产出时）
    error: str | None = None                    # 错误详情（失败、取消或超时时）
    stop_reason: str | None = None              # 护栏提前终止原因（如 token_capped / turn_capped / loop_capped）
    started_at: datetime | None = None          # UTC 开始时间
    completed_at: datetime | None = None        # UTC 完成时间
    ai_messages: list[dict[str, Any]] | None = None
    token_usage_records: list[dict[str, int | str | None]] = field(default_factory=list)
    usage_reported: bool = False
    admission_failure: bool = False             # 是否在进入执行前因准入拒绝或排队超时失败
    provider_outage: bool = False               # 是否因共享模型提供商不可达（busy / transient）终止
    tool_executed: bool = False                 # 终止前是否已执行过工具（决定批处理故障重试是否退还尝试次数）
    tool_receipts: list[dict[str, Any]] | None = field(default=None, kw_only=True)
    bash_executions: list[dict[str, Any]] | None = field(default=None, kw_only=True)
    knowledge_sources: list[dict[str, Any]] = field(default_factory=list, kw_only=True)
    cancel_event: threading.Event = field(default_factory=threading.Event, repr=False)
    execution_done_event: threading.Event = field(default_factory=threading.Event, init=False, repr=False)
```

核心字段设计要点：
- **`task_id`（`execution_id`）与 `external_task_id` 解耦**：部分模型提供商会在不同的父运行中复用 `call_0` 这类 `tool_call_id`。`execute_async()` 始终使用服务端生成的 `execution_id = str(uuid.uuid4())` 作为进程级注册表主键（写入 `task_id`），仅将外部传入的关联 ID 存放在 `external_task_id` 中用于日志追踪。
- **`stop_reason`**：当子代理因护栏上限提前停止时，若仍产出可用部分结果则保持 `status=COMPLETED` 并附带 `stop_reason`；若无可用产出则标记为 `FAILED` 并附带 `stop_reason`。
- **`admission_failure` 与 `provider_outage`**：明确区分「本地进程容量满/排队超时」与「上游模型服务不可用」。持久批处理任务遇到 `provider_outage=True` 且 `tool_executed=False` 时可暂停并退还重试额度，避免在服务中断期间耗尽 `max_attempts`。
- **`tool_receipts`、`bash_executions` 与 `knowledge_sources`**：在流式执行过程中逐块增量归集工具回执、Bash 执行证据与知识检索来源快照，避免后续上下文压缩擦除早期证据。
- **`execution_done_event`**：仅在流关闭、沙箱与扩展清理以及容量槽位释放全部完成后打开，确保超时对外发布 `TIMED_OUT` 后仍可准确等待后台收尾完成。

### 7.2.4 内置 Sub-Agent 类型

DeerFlow 内置两种 Sub-Agent，定义在 `backend/packages/harness/deerflow/subagents/builtins/` 目录下。

#### `general-purpose`（通用子代理）

位于 `backend/packages/harness/deerflow/subagents/builtins/general_purpose.py`，适用于需要上下文隔离、并行分治或专用工具/指令显著提升效果的边界明确任务。注意其 `max_turns` 已提升至 **`150`**：

```python
GENERAL_PURPOSE_CONFIG = SubagentConfig(
    name="general-purpose",
    description="""A capable agent for bounded exploration and action when there is clear delegation benefit.

Use this subagent when:
- Its specialist tools, skills, model, or instructions materially improve the result
- It owns one independent, non-overlapping part of genuinely parallel work
- A bounded, context-heavy investigation should be isolated from the lead context

Do NOT use merely because work is complex or multi-step, or merely because it is sequential;
a bounded dependent chain may still be delegated when specialist or context-isolation benefit
clearly wins. Do not use when it would duplicate repository discovery or overlap side effects.""",
    system_prompt="""You are a general-purpose subagent working on a delegated task...""",
    tools=None,  # 继承父 Agent 全部工具
    disallowed_tools=["task", "ask_clarification", "present_files"],
    model="inherit",
    max_turns=150,
)
```

#### `bash`（命令执行子代理）

位于 `backend/packages/harness/deerflow/subagents/builtins/bash_agent.py`，专用于需要隔离冗长终端日志或并行执行独立 Shell 工作流的场景，工具集限制为沙箱文件与命令工具：

```python
BASH_AGENT_CONFIG = SubagentConfig(
    name="bash",
    description="""Command execution specialist for bounded shell workflows with clear delegation benefit.

Use this subagent when:
- A multi-command workflow's logs or intermediate state would materially displace lead context
- It owns an independent, non-overlapping shell workload that can run in parallel
- Keeping a justified sequential command chain in one isolated context reduces coordination cost

Routine git, build, test, or deploy operations are not sufficient reason to delegate.
Use the direct bash tool when delegation and synthesis cost more than the bounded workflow.""",
    system_prompt="""You are a bash command execution specialist...""",
    tools=["bash", "ls", "read_file", "write_file", "str_replace"],
    disallowed_tools=["task", "ask_clarification", "present_files"],
    model="inherit",
    max_turns=60,
)
```

| Sub-Agent | 源码路径 | 工具范围 | 默认 `max_turns` | 禁止工具 |
| --- | --- | --- | --- | --- |
| `general-purpose` | `subagents/builtins/general_purpose.py` | 继承父 Agent 全部工具 | `150` | `task`, `ask_clarification`, `present_files` |
| `bash` | `subagents/builtins/bash_agent.py` | `bash`, `ls`, `read_file`, `write_file`, `str_replace` | `60` | `task`, `ask_clarification`, `present_files` |

## 7.3 SubagentExecutor 与隔离事件循环执行模型

早期版本的 Sub-Agent 曾尝试使用多个线程池管理调度、执行与同步调用隔离，但在高并发排队、异步客户端复用以及取消收尾方面容易产生线程占用与资源泄漏。DeerFlow 2.3.0-dev 彻底移除了多线程池模型，改为**单进程持久隔离 asyncio 事件循环 + 异步 FIFO 准入控制器**架构。

### 7.3.1 持久隔离 asyncio 事件循环

在 `backend/packages/harness/deerflow/subagents/executor.py` 中，无论是同步入口 `execute()` 还是后台异步入口 `execute_async()`，都会将协程提交到进程内长期存活的隔离 asyncio 事件循环执行：

- **统一绑定异步资源**：共享异步客户端与进程级准入控制器始终绑定在同一长期存活的事件循环上，避免每次调用新建短生命周期事件循环导致连接池失效或跨循环异常。
- **上下文快照复制**：在提交至隔离循环前，通过 `_copy_isolated_subagent_context()` 复制父调用链的 `contextvars`（过滤掉绑定在父循环上的回调处理器），并将追踪上下文、知识作用域等元数据安全传递至子任务。
- **流式执行与增量收割**：`_aexecute()` 使用 `agent.astream(..., stream_mode="values")` 迭代状态更新，在每次产出时检查 `result.cancel_event`，并增量更新 `ai_messages`、`token_usage_records`、`tool_receipts`、`bash_executions` 与 `knowledge_sources`。

### 7.3.2 同步与后台异步提交

`execute_async()` 的核心流程如下（摘自 `backend/packages/harness/deerflow/subagents/executor.py`）：

```python
def execute_async(self, task: str, task_id: str | None = None) -> str:
    """Start a task execution in the background."""
    execution_id = str(uuid.uuid4())

    result = SubagentResult(
        task_id=execution_id,
        external_task_id=task_id,
        trace_id=self.trace_id,
        status=SubagentStatus.PENDING,
    )

    parent_context = _copy_isolated_subagent_context()

    with _background_tasks_lock:
        _background_tasks[execution_id] = result

    async def run_with_timeout() -> SubagentResult:
        if result.cancel_event.is_set():
            result.try_set_terminal(
                SubagentStatus.CANCELLED,
                error="Cancelled before the execution started",
                tool_receipts=result.snapshot_tool_receipts(),
            )
            _mark_background_execution_done(execution_id, result)
            return result

        timeout = _ExecutionTimeout(
            self.config.timeout_seconds,
            SubagentStatus.TIMED_OUT,
            f"Execution timed out after {self.config.timeout_seconds} seconds",
        )
        result._execution_timeout = timeout
        execution_task = asyncio.create_task(
            self._aexecute(task, result),
            name=f"subagent-{self.config.name}-execution",
        )
        outcome, supervised = await self._await_admitted_execution(
            execution_task,
            result,
            timeout,
            execution_id=execution_id,
        )
        return outcome
```

值得注意的工程细节：
1. **超时计时起点在准入之后**：`_ExecutionTimeout` 持有 `admitted: asyncio.Event`，只有在真正获得执行槽位后才开始计算 `timeout_seconds`，避免排队等待时间挤占子代理自身的执行时长。
2. **启动前取消握手**：在创建 `execution_task` 前优先检查 `result.cancel_event`，防止任务尚未进入准入队列就被取消后仍错误占用槽位。
3. **终态单写保护与清理**：通过 `result.try_set_terminal(...)` 配合 `_state_lock` 保证终态仅发布一次；`cleanup_background_task()` 仅在任务进入终态后清理注册表条目。

## 7.4 `SubagentExecutionCapacity` FIFO 异步准入控制

所有原生 Sub-Agent 的并发控制均由 `SubagentExecutionCapacity`（位于 `backend/packages/harness/deerflow/subagents/capacity.py`）与 `SubagentRuntimeConfig`（位于 `backend/packages/harness/deerflow/config/subagent_runtime_config.py`）共同完成。

### 7.4.1 运行时容量配置（`SubagentRuntimeConfig`）

`subagent_runtime` 是启动期生效的进程级容量与检查点配置：

```yaml
subagent_runtime:
  checkpoint_enabled: false      # 是否持久化原生子任务检查点（需 SQLite 文件存储并重启 Gateway）
  max_running: 3                 # 单 Gateway 进程最大并发执行数（范围 1-64，默认 3）
  max_queued: 64                 # 最大排队等待数（范围 0-10000，默认 64）
  admission_policy: queue        # 槽位满时的策略：queue（排队）或 reject（立即拒绝）
  queue_timeout_seconds: 300     # 排队最长等待秒数（范围 1-86400，默认 300）
```

### 7.4.2 FIFO 无线程排队与槽位交接

`SubagentExecutionCapacity` 的核心设计原则是：**排队的子任务只持有一个 `asyncio.Future`，绝不占用操作系统线程**。

```python
class SubagentExecutionCapacity:
    """FIFO async capacity controller; queued work never owns a thread."""

    def __init__(self, config: SubagentRuntimeConfig) -> None:
        self._config = config
        self._lock = asyncio.Lock()
        self._running = 0
        self._waiters: deque[asyncio.Future[None]] = deque()

    async def _acquire(self, *, wait=True) -> None:
        waiter: asyncio.Future[None] | None = None
        async with self._lock:
            if self._running < self._config.max_running:
                self._running += 1
                return
            queued = sum(not candidate.done() for candidate in self._waiters)
            if not wait or self._config.admission_policy == "reject" or queued >= self._config.max_queued:
                raise SubagentCapacityRejected(
                    f"Subagent execution capacity is full ({self._config.max_running} running, {queued} queued)"
                )
            waiter = asyncio.get_running_loop().create_future()
            self._waiters.append(waiter)

        try:
            await asyncio.wait_for(waiter, timeout=self._config.queue_timeout_seconds)
        except (TimeoutError, asyncio.CancelledError) as exc:
            await self._run_cancellation_safe(self._remove_abandoned_waiter(waiter))
            if isinstance(exc, asyncio.CancelledError):
                raise
            raise SubagentCapacityTimeout(
                f"Timed out after {self._config.queue_timeout_seconds}s waiting for a subagent execution slot"
            ) from exc

    @asynccontextmanager
    async def slot(self, *, wait=True) -> AsyncIterator[None]:
        await self._acquire(wait=wait)
        try:
            yield
        finally:
            await self._release_cancellation_safe()
```

其并发安全机制包含三项关键设计：
- **显式准入异常**：满载拒绝抛出 `SubagentCapacityRejected`，排队超时抛出 `SubagentCapacityTimeout`（均继承自 `SubagentCapacityError`），由执行器记录 `admission_failure=True`。
- **FIFO 槽位直接移交**：`_release_locked()` 从 `_waiters` 队首弹出下一个未完成的 `waiter` 并直接 `set_result(None)`，保持 `_running` 计数不变，避免惊群效应与插队饥饿。
- **防取消中断的释放保护**：`_run_cancellation_safe()` 使用 `asyncio.shield` 排空槽位归还逻辑，确保即使外部连续触发 `CancelledError`，也不会出现槽位泄漏或已移交槽位丢失。
- **跨线程只读快照**：`snapshot()` 返回不可变的 `SubagentCapacitySnapshot(max_running, running, max_queued, queued, admission_policy)`，使用原子 `len(self._waiters)` 读取队列深度，供配置热校验与观测使用。

## 7.5 结构化状态契约与父侧确定性验收

主 Agent 调用 `task` 工具委派子代理后，返回给模型的文本属于「模型可见展示内容」；为了避免前后端和运行时通过脆弱的正则去解析自然语言，DeerFlow 引入了强约束的**结构化状态契约**与**父侧确定性验收层**。

### 7.5.1 `ToolMessage.additional_kwargs` 状态契约

`backend/packages/harness/deerflow/subagents/status_contract.py` 定义了前后端共享的 `ToolMessage.additional_kwargs` 元数据键集合（并与 `contracts/subagent_status_contract.json` 跨 Python/TypeScript 锁定枚举值）：

| 元数据键常量 | 字段名 | 说明 |
| --- | --- | --- |
| `SUBAGENT_STATUS_KEY` | `subagent_status` | 枚举值：`completed`、`failed`、`cancelled`、`timed_out`、`polling_timed_out` |
| `SUBAGENT_STOP_REASON_KEY` | `subagent_stop_reason` | 护栏提前结束原因：`token_capped`、`turn_capped`、`loop_capped`、`model_length_capped`、`model_stream_interrupted` |
| `SUBAGENT_ERROR_KEY` | `subagent_error` | 截断上限 2000 字符的错误说明（仅非 `completed` 状态携带） |
| `SUBAGENT_RESULT_BRIEF_KEY` | `subagent_result_brief` | 有界结果摘要（仅 `completed` 状态携带） |
| `SUBAGENT_RESULT_SHA256_KEY` | `subagent_result_sha256` | 完整结果文本的 64 位小写 SHA-256 摘要 |
| `SUBAGENT_MODEL_NAME_KEY` | `subagent_model_name` | 本次子代理实际使用的模型名称 |
| `SUBAGENT_TOKEN_USAGE_KEY` | `subagent_token_usage` | 经 `normalize_token_usage()` 校验的 `input_tokens` / `output_tokens` / `total_tokens` 快照 |
| `SUBAGENT_TOOL_RECEIPTS_KEY` | `subagent_tool_receipts` | 子代理流中收集的合法工具回执列表 |
| `SUBAGENT_RECEIPT_VERDICT_KEY` | `subagent_receipt_verdict` | 父侧引用核验裁决（仅 `completed` 状态，提示性执行证据） |
| `SUBAGENT_ACCEPTANCE_VERDICT_KEY` | `subagent_acceptance_verdict` | 父侧确定性验收清单裁决（仅 `completed` 状态） |

核心契约函数：
- `make_subagent_additional_kwargs(...)`：在生产者边界严格校验 `status` 与 `stop_reason` 合法性，自动截断超长文本并计算 `sha256`。
- `format_subagent_result_message(...)`：生成模型可见文本；若携带 `stop_reason`，自动折叠 `(capped: token budget)` 等可读提示，使主 Agent 无需解析元数据即可区分「正常完成」与「触及护栏上限」。
- `read_subagent_result_metadata(...)`：消费端统一解析入口，兼容历史检查点中遗留的 `max_turns_reached` 并自动归一化为 `completed/failed + turn_capped`。

### 7.5.2 父侧确定性验收（`acceptance_checks.py`）

当主 Agent 在 `task` 委派中附带 `acceptance_criteria` 时，子代理完成后由 `backend/packages/harness/deerflow/subagents/acceptance_checks.py` 在**父侧代码中**直接校验可判定条件，防止子代理自报「已完成」却未真正产出合规文件或通过测试。

支持的可判定叶子规则家族包括：

| 规则语法 | 校验行为 |
| --- | --- |
| `file:<path> exists` / `file:<path> non-empty` | 在当前线程共享工作区（`/mnt/user-data/...`）内执行有界字节读取与元信息探测，超出 50,000 字节上限时仅依据 `stat` 大小判定，绝不做无界读取 |
| `file:<path> json-valid` | 有界 UTF-8 JSON 语法解析（上限 50,000 字节），拒绝 `NaN`/`Infinity` |
| `file:<path> json-keys:[...]` | 校验有界 JSON 对象的顶层必备键集合 |
| `file:<path> csv-columns:["id","name"]` | 校验 UTF-8 CSV（允许 BOM）表头是否包含精确所需列 |
| `file:<path> markdown-headings:[...]` | 校验有界 UTF-8 Markdown 文档中的精确 ATX 标题文本 |
| `file_written:<path>` | 校验声明写入的文件在共享工作区内存在且可读回 |
| `tests_passed:<command>` | 锚定到子代理流中真实记录的 `bash_executions`（`status=success`），并按 Shell 命令结构与主流测试框架摘要（pytest、jest、Go test、unittest、Node TAP、Cargo、Maven/Gradle）核验确实运行并有通过用例，拒绝「0 passed」或仅在 `echo`/注释中提及命令的伪匹配 |

词汇分层与防误判原则：
- 每条验收叶子的布尔字段严格命名为 `checked` 与 `holds`（绝不使用 `satisfied`/`passed`），任何无法在代码中确定判定的条件一律输出 `checked=False` 并渲染为 `UNVERIFIED`，绝不静默放行。
- 面向模型的裁决文本始终附带固定边界声明：`execution evidence only, does not validate claim correctness`，避免自动化偏见。

## 7.6 SQL 持久化 `batch_task` 依赖图与自动续接

对于需要批量扇出、跨进程重启存活或包含先后依赖关系的子代理工作流，DeerFlow 提供了基于 SQL 的持久化批处理服务（参见 `backend/docs/BATCH_CONTINUATION.md`、`backend/packages/harness/deerflow/config/subagent_batches_config.py` 与 `backend/app/subagent_batches/continuation.py`）。

### 7.6.1 `SubagentBatchesConfig` 配置边界

在 `config.yaml` 中可通过 `subagent_batches` 启用并限制批处理调度器（启动期生效）：

```yaml
subagent_batches:
  enabled: true
  poll_interval_seconds: 1.0
  lease_seconds: 120
  max_items_per_batch: 5000
  default_max_live_items: 100
  max_live_items_per_batch: 1000
  default_max_running_items: 3
  max_running_items_per_batch: 64
  max_attempts: 3
  max_result_chars: 100000
  result_preview_max_chars: 2000
```

### 7.6.2 批内 `depends_on` DAG 与故障暂停语义

持久化批处理支持在同批次任务项之间声明 `depends_on` 前置键：

1. **保存前校验**：未知前置键、自引用以及环依赖会在入库前被直接拒绝。
2. **零槽位等待**：存在未完成前置依赖的任务项不会占用工作槽位，直到所有前置项均**成功且无护栏 `stop_reason`**。
3. **失败级联传播**：可重试的前置尝试会让下游保持等待；一旦前置项耗尽重试、被取消或以受限部分结果终结，Gateway 会在同一数据库事务中将所有未启动的后代项标记为失败，而无依赖关系的其他分支继续运行。
4. **两种暂停的差异处理**：
   - **用户暂停（User pause）**：若所有任务项均已进入终态，批次可直接收口并允许后续 `continuation` 进入常规准入检查。
   - **提供商故障暂停（Provider outage）**：即便所有任务项已终结，批次仍保持暂停，自动续接继续等待，直到提供商恢复后由人工/系统执行恢复，再触发收口与准入。

### 7.6.3 `BatchContinuations` 与可撤销 `AgentRuns` 授权

当用户为批处理配置了 `continuation`（自动父线程续接）时，由 `BatchContinuations`（位于 `backend/app/subagent_batches/continuation.py`）负责在批次完成后于原对话中自动拉起后续主运行：

```text
源 Run 提交 batch_task (含 continuation)
   │
   ├─ prepare(): 通过 agent_runs_host.capture_batch_authority() 捕获可撤销授权快照
   │             校验源 Run 处于 pending/running，记录 thread_incarnation、goal 与 knowledge_scope
   │
   ▼  (所有批次项完成 + 源 Run 成功落盘)
   │
   └─ dispatch():
        1. restore_batch_authority() 重新校验当前账号状态、权限上限、token 版本与线程归属
        2. 校验源 Run 成功且无硬停止（GOAL_RUN_HARD_STOP_REASONS），校验 thread_incarnation 未变化
        3. 若存在未回答的人工输入请求（human_input），返回 waiting 并保持租约
        4. 若绑定了活跃 Goal，仅在 Goal 处于 external_wait 时唤醒并消耗一次续接额度
        5. 通过 runs.start_batch_followup() 以隐藏用户消息（hide_from_ui=True）和 ExecutionFence 拉起后续 Run
```

安全与权限保障：
- **不持久化凭据**：数据库仅持久化原始权限上限、账号 token 版本与认证来源，绝不保存 Cookie、API Key 或内存能力对象。
- **准入前复核**：每个批处理项在工具发现前以及获取原生执行槽位后均会复核所有者身份与角色；账号被禁用、删除或角色变更均会拒绝旧任务项。
- **撤销与幂等**：取消批次会同步撤销 SQL `ExecutionFence` 并中止已准入的续接 Run（需 `runs:cancel` 权限）；稳定幂等键确保即使准入响应丢失也不会重复拉起多个 Run。

## 7.7 持久化后台协调工作器（Coordination Workers）

除了面向单次对话的 `task` 与 `batch_task`，DeerFlow Gateway 还提供了一套**崩溃可恢复的持久化后台协调工作器体系**，用于将长期目标拆解为多个带依赖关系的后台 Worker 任务并独立驱动其生命周期。

### 7.7.1 架构分层与核心组件

该体系由 Harness 协议桥接、Gateway 工作器运行时以及 LangGraph 协调规划图三层组成：

```text
Lead Agent / 外部入口
   │  BackgroundTaskRequest
   ▼
CoordinationTaskRuntime (backend/packages/harness/deerflow/coordination_runtime.py)
   │  进程内桥接协议（start_background / background_view / submit_input / resume_task / cancel）
   ▼
CoordinationWorkers (backend/app/gateway/coordination_workers.py)
   │  ├─ SQL 持久化任务状态与生命周期驱动（_drivers / _cancellations）
   │  ├─ 可恢复运行授权（_new_grant，基于 DB 时钟的 24h 租期，绑定 WORKER_PERMISSIONS）
   │  └─ start_recovery() 后台恢复循环，保障 Gateway 重启后继续接管未完任务
   ▼
Coordinator Planning Graph (backend/app/gateway/coordinator_agent.py)
      PlannedTask / TaskDecision（最多 8 个带 depends_on 依赖顺序的 Worker 任务）
```

### 7.7.2 Harness 桥接协议（`coordination_runtime.py`）

`backend/packages/harness/deerflow/coordination_runtime.py` 定义了不可变的 `BackgroundTaskRequest` 与 `CoordinationTaskRuntime` 协议，使 Harness 层的工具无需直接依赖 Gateway 实现：

```python
@dataclass(frozen=True)
class BackgroundTaskRequest:
    user_id: str
    thread_id: str
    run_id: str
    tool_call_id: str
    assistant_message_id: str
    title: str
    prompt: str
    assistant_id: str
    runs: Any
    thread_incarnation: str | None
    context: dict
    config: dict
    knowledge_scope: dict | None

class CoordinationTaskRuntime(Protocol):
    async def start_background(self, request: BackgroundTaskRequest) -> dict: ...
    async def background_view(self, owner: str, thread_id: str, task_id: str) -> dict: ...
    async def submit_input(self, owner: str, task_id: str, *, request_id: str, content: str, runs: Any = None, allow_reopen: bool = True) -> dict: ...
    async def resume_task(self, owner: str, task_id: str, *, request_id: str, value: str, expected_execution_id: str, clarification_only: bool) -> dict: ...
    async def cancel(self, runs: Any, owner: str, task_id: str, revision: int) -> dict: ...
```

同时通过 `background_tool_submission_key(thread_id, thread_incarnation, assistant_message_id, tool_call_id)` 生成 SHA-256 幂等提交键，防止重试时重复派发后台 Worker。

### 7.7.3 Gateway 运行时与恢复循环（`CoordinationWorkers`）

`CoordinationWorkers`（位于 `backend/app/gateway/coordination_workers.py`）负责持久任务的授权、准入、监控与崩溃恢复：
- **可恢复运行授权**：`_new_grant()` 将调用方权限收敛至 `WORKER_PERMISSIONS`（`runs:create`、`runs:read`、`runs:cancel`、`threads:read`、`threads:write`），使用数据库时钟签发 24 小时有效期（`GRANT_LIFETIME`），任一接管恢复的 Gateway 实例均可重新校验授权是否有效或已被撤销。
- **防嵌套与防循环唤醒**：`start_background()` 禁止已有 Worker 线程再次拉起后台任务，也禁止 `coordination_wakeup` 来源的 Run 派生新的后台任务。
- **崩溃恢复**：Gateway 启动后调用 `start_recovery()` 运行后台恢复循环，自动扫描数据库中处于 `QUEUED`、`RUNNING`、`CANCELLING` 的任务并恢复驱动。

### 7.7.4 LangGraph 协调规划图（`coordinator_agent.py`）

对于显式协调的根任务，`backend/app/gateway/coordinator_agent.py` 构建了一个专用的 LangGraph `StateGraph(MessagesState)` 规划图，将用户根目标拆解为最多 **8** 个带 `depends_on` 依赖顺序的 Worker 任务：

```python
class PlannedTask(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: TaskKey                                              # 唯一任务键（1-64 字符）
    objective: TaskObjective                                  # 自包含任务目标（1-16384 字符）
    assistant_id: str | None = Field(default=None, min_length=1, max_length=128)
    depends_on: list[TaskKey] = Field(default_factory=list, max_length=8)

class TaskDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tasks: list[PlannedTask] = Field(min_length=1, max_length=8)
```

规划图的执行拓扑极其紧凑且确定：

```text
START ──→ plan ──(条件路由)──┬──→ inspect_task ──→ plan_after_inspection ──→ submit_task_decision ──→ END
                            └──→ submit_task_decision ─────────────────────────────────────────────→ END
```

- **单次工具调用约束**：`plan` 节点每次必须返回且仅返回一个合法工具调用（允许先调用一次 `inspect_task` 查看当前子任务状态，再调用 `submit_task_decision` 提交最终决策），违规或传输错误会触发 `RetryPolicy(max_attempts=2)` 重试。
- **结果汇聚约定**：规划提示词要求多任务计划的最后一个任务依赖所有未覆盖的终结分支，负责将前置 Worker 的结果合成为面向用户根目标的完整答复；开启 `pii_redaction.enabled` 时还会对输入规划图的人类消息自动脱敏。

## 7.8 自定义 Sub-Agent 扩展实践

在 DeerFlow 2.3.0-dev 中，扩展专用 Sub-Agent 无需修改核心执行器源码，只需在 `config.yaml` 的 `subagents` 段中声明 `custom_agents`（对应 `CustomSubagentConfig`）或覆写内置 `agents`（对应 `SubagentOverrideConfig`）：

```yaml
subagents:
  timeout_seconds: 1800
  max_total_per_run: 6
  agents:
    general-purpose:
      max_turns: 150
      timeout_seconds: 1800
  custom_agents:
    code-auditor:
      description: "当需要对独立模块进行只读安全与规范审计时委派此子代理。"
      system_prompt: |
        你是一名代码安全审计专家，只读取与分析代码，不修改工作区文件。
        输出需包含问题定位、风险等级与修复建议。
      tools:
        - ls
        - read_file
      disallowed_tools:
        - task
        - ask_clarification
        - present_files
      skills: []
      model: inherit
      max_turns: 40
      timeout_seconds: 600
```

> **🏢 企业级建议**：生产环境中务必保持 `disallowed_tools` 包含 `"task"` 以防止子代理嵌套调用造成资源耗尽；同时结合 `subagent_runtime.max_running`、`subagent_runtime.max_queued` 与 `subagents.token_budget` 建立多层确定性护栏。

## 本章小结

本章基于 DeerFlow 2.3.0-dev 源码解析了 Sub-Agent 子代理与后台工作器体系：

1. **配置与状态模型**：`SubagentConfig` 控制工具/技能裁剪、模型继承与轮数预算（内置 `general-purpose` 为 `max_turns=150`，`bash` 为 `max_turns=60`）；`SubagentResult` 解耦了服务端 `task_id`（`execution_id`）与外部 `external_task_id`，并完整记录 `stop_reason`、`admission_failure`、`provider_outage` 与 `tool_receipts`。
2. **异步执行与准入控制**：使用持久隔离 asyncio 事件循环与 `SubagentExecutionCapacity` FIFO 准入控制器，排队任务零线程占用，超时自准入后起算，且具备防取消中断的槽位释放保护。
3. **契约与确定性验收**：`status_contract.py` 通过 `ToolMessage.additional_kwargs` 锁定结构化状态与护栏元数据；`acceptance_checks.py` 在父侧代码中验证文件、CSV、JSON、Markdown 与测试执行证据，无法判定的条件显式标记为 `UNVERIFIED`。
4. **持久化编排与后台协调**：SQL 持久化 `batch_task` 支持 `depends_on` DAG、提供商故障暂停与基于可撤销 `AgentRuns` 授权的 `BatchContinuations`；`CoordinationWorkers` 与 `coordinator_agent.py` 进一步提供崩溃可恢复的后台 Worker 与最多 8 任务的 LangGraph 规划分解能力。

---

**下一步**：阅读第八章，掌握 Sandbox 的安全隔离与执行环境设计。
