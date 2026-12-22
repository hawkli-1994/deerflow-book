# 第十三章 · Human-in-the-Loop 人工审批机制

> **本章目标**：
> 1. 清晰区分 DeerFlow 2.3.0-dev **原生内置（Built-in）**的工具审批子系统与**自定义二次开发（Custom Extension）**扩展边界
> 2. 深入源码剖析 `HitlApprovalConfig`、字节码指纹 `action_fingerprint()`、无工具 LLM 审查器 `review_operation()`、`ToolApprovalMiddleware` 与 SQL `ApprovalStore` 的完整实现
> 3. 掌握如何基于真实 Gateway 审批 API（`/api/threads/{thread_id}/tool-approvals*`）接入飞书/Slack 审批卡片与企业合规归档

---

## 13.1 能力映射：DeerFlow 原生 HITL vs. 二次开发扩展点

在企业级 Agent 落地中，涉及外部系统写入、敏感数据访问、不可逆文件或命令执行等高风险工具调用时，不能让模型完全「盲目自治」。DeerFlow（`bytedance/deer-flow` `2.3.0-dev`）已经内置了完整的**运行时工具审批（Tool Approval）子系统**；在进行二次开发前，应先明确哪些能力已开箱即用，哪些属于组织定制扩展：

| 能力领域 | 归属 | 对应模块 / 扩展点 | 核心职责 |
|----------|------|-------------------|----------|
| **审批策略配置** | **Built-in 原生** | `backend/packages/harness/deerflow/config/hitl_approval_config.py` | `HitlApprovalConfig`：`ask`/`auto`/`full` 模式、白/黑/必问工具名单、载荷与动作数上限 |
| **操作指纹与例行工具白名单** | **Built-in 原生** | `backend/packages/harness/deerflow/approvals/policy.py` | `action_fingerprint()` 字节码哈希（`marshal.dumps`）、`is_routine_tool()` 可调用对象身份校验 |
| **Auto 模式独立审查** | **Built-in 原生** | `backend/packages/harness/deerflow/approvals/reviewer.py` | 无工具 LLM 审查器 `review_operation()`，异常/超限时 fail-closed 降级为 `ask` |
| **运行时拦截与挂起恢复** | **Built-in 原生** | `backend/packages/harness/deerflow/approvals/middleware.py`、`runtime.py` | `ToolApprovalMiddleware`、LangGraph `interrupt()`、子 Agent 跨事件循环桥接 `ApprovalRuntimeProxy` |
| **持久化与并发防重** | **Built-in 原生** | `backend/packages/harness/deerflow/approvals/store.py`、`persistence/tool_approvals/model.py` | `ApprovalStore`、`ToolApprovalRow`（迁移 `0053_tool_approvals.py`）、CAS `decide()`、线程级授权撤销与 `RunJournal` 审计 |
| **HTTP 审批接口** | **Built-in 原生** | `backend/app/gateway/tool_approvals.py`、`routers/thread_runs.py` | `/api/threads/{thread_id}/tool-approvals*`，强制交互式会话校验与 JSON Schema Draft 2020-12 参数校验 |
| **飞书 / Slack 审批卡片** | **Custom Extension** | 对接 `/api/threads/{thread_id}/tool-approvals*` | 轮询或事件桥接推送待审批卡片，引导审批人通过交互式会话提交审批 |
| **长期合规归档（S3/OSS）** | **Custom Extension** | 导出 `tool_approvals` 表与 `RunJournal` 审计事件 | 满足金融/政企 7 年留存与 WORM 归档需求，不重复造审批状态表 |

---

# 第一部分：DeerFlow 原生 Tool Approval 机制（Built-in）

本部分所有路径、类名、函数签名与路由均基于上游 `bytedance/deer-flow`（`main` / `2.3.0-dev`）源码核验。

## 13.2 审批策略配置：`HitlApprovalConfig`

> 源码位置：`backend/packages/harness/deerflow/config/hitl_approval_config.py`

DeerFlow 通过操作员级 Pydantic 配置 `HitlApprovalConfig` 统一管理运行时工具审批边界。它支持三种权限模式：

- **`ask`（默认）**：对非例行工具与未知/MCP 工具一律请求人工审批。
- **`auto`**：先交由独立、无工具的 LLM 审查器 `review_operation()` 评估风险与授权依据；仅当风险为 `low`/`medium` 且授权明确或隐含时放行，其余 fail-closed 转交人工 `ask`，高危/恶意直接 `deny`。
- **`full`**：自动放行大部分工具，但 **`deny_tools` 与 `always_ask_tools` 依然强制生效**。

```python
# 来源：bytedance/deer-flow/backend/packages/harness/deerflow/config/hitl_approval_config.py
class HitlApprovalConfig(BaseModel):
    """Operator-owned policy for runtime tool approval and independent review."""

    enabled: bool = Field(
        default=False,
        description="Enable runtime approval of selected and unknown tools",
    )
    tools: list[str] = Field(
        default_factory=list,
        description="Explicitly review these tools, including trusted read tools",
    )
    non_interactive: Literal["deny", "allow"] = Field(
        default="deny",
        description="Legacy Ask-mode unattended override; Auto uncertainty and child runs still fail closed",
    )
    max_actions: int = Field(default=32, ge=0)
    default_mode: Literal["ask", "auto", "full"] = "ask"
    allowed_modes: list[Literal["ask", "auto", "full"]] = Field(
        default_factory=lambda: ["ask", "auto"]
    )
    review_unknown_tools: bool = Field(default=True)
    allow_tools: list[str] = Field(default_factory=list)
    deny_tools: list[str] = Field(default_factory=list)
    always_ask_tools: list[str] = Field(default_factory=list)
    reviewer_model: str | None = Field(default=None)
    reviewer_timeout_seconds: float = Field(default=30, gt=0, le=120, allow_inf_nan=False)
    reviewer_max_input_bytes: int = Field(default=64 * 1024, ge=1024, le=512 * 1024)
    max_payload_bytes: int = Field(default=512 * 1024, ge=1024, le=2 * 1024 * 1024)
    child_approval_timeout_seconds: float = Field(default=300, gt=0, le=3600, allow_inf_nan=False)
```

在 `_validate_policy()` 中，DeerFlow 在启动期即执行强约束校验：
1. `default_mode` 必须属于非空且无重复的 `allowed_modes`（默认不包含 `full`，防止误开启全放行）。
2. `allow_tools` 与 `deny_tools | always_ask_tools` 存在交集时直接抛出 `ValueError`，拒绝含糊策略上线。
3. `max_actions`（默认 `32`）限制单轮工具调用批量上限，`max_payload_bytes`（默认 `512 KiB`）限制审批卡片及编辑后参数的字节上限。

生产环境典型的 `config.yaml` 配置片段如下：

```yaml
# config.yaml — 内置 hitl_approval 配置示例
hitl_approval:
  enabled: true
  default_mode: auto
  allowed_modes: ["ask", "auto"]
  review_unknown_tools: true
  max_actions: 32
  max_payload_bytes: 524288
  allow_tools: []
  deny_tools: ["delete_production_db"]
  always_ask_tools: ["bash", "write_file"]
  reviewer_timeout_seconds: 30
  child_approval_timeout_seconds: 300
```

## 13.3 确定性策略边界与字节码指纹：`approvals/policy.py`

> 源码位置：`backend/packages/harness/deerflow/approvals/policy.py`

很多自研审批系统仅凭「工具名 + 参数」判断是否复用历史审批，极易被同名 MCP 工具替换、热重载篡改或远程 `readOnlyHint` 伪造绕过。DeerFlow 在 `approvals/policy.py` 中建立了严格的确定性安全边界：

1. **字节码级实现摘要（`_callable_implementation` & `action_fingerprint`）**：
   - `tool_descriptor(tool)` 提取工具名、来源上下文（`tool_provenance_context(tool)`）、JSON Schema、审批绑定标记（`deerflow_approval_binding`）以及 `func`/`coroutine` 的实现摘要。
   - `_callable_implementation()` 递归遍历 `functools.partial`、`__wrapped__` 与闭包自由变量（`code.co_freevars`），并对 Python `CodeType` 执行 `hashlib.sha256(marshal.dumps(code)).hexdigest()`，将真实执行字节码绑定到指纹中。
   - `action_fingerprint(descriptor, arguments, policy_digest)` 计算 `{"tool": descriptor, "arguments": arguments, "policy": policy_digest}` 的规范 JSON（`canonical_json`，`allow_nan=False`）SHA-256 哈希。只要工具代码、参数或审批策略发生任何变化，既有审批与线程授权即自动失效。

```python
# 来源：bytedance/deer-flow/backend/packages/harness/deerflow/approvals/policy.py
def _callable_implementation(function: Any, seen: set[int]) -> dict | None:
    """Bind both execution paths and callable adapters without hashing mutable runtime state."""
    if id(function) in seen:
        return {"recursive": True}
    if len(seen) >= 32:
        return None
    seen = {*seen, id(function)}
    if isinstance(function, functools.partial):
        implementation = _callable_implementation(function.func, seen)
        try:
            arguments = digest({"args": function.args, "kwargs": function.keywords})
        except (TypeError, ValueError):
            return None
        return {"partial": implementation, "arguments": arguments} if implementation else None
    if inspect.ismethod(function):
        function = function.__func__
    code = getattr(function, "__code__", None)
    if not isinstance(code, CodeType):
        return None
    adapters = {}
    wrapped = getattr(function, "__wrapped__", None)
    if wrapped is not None:
        adapters["wrapped"] = _callable_implementation(wrapped, seen)
    for name, cell in zip(code.co_freevars, function.__closure__ or ()):
        try:
            value = cell.cell_contents
        except ValueError:
            continue
        if callable(value):
            adapters[name] = _callable_implementation(value, seen)
    if any(value is None for value in adapters.values()):
        return None
    return {
        "module": function.__module__,
        "name": function.__qualname__,
        "code": hashlib.sha256(marshal.dumps(code)).hexdigest(),
        "adapters": adapters,
    }


def action_fingerprint(descriptor: dict, arguments: dict, policy_digest: str) -> str:
    return digest({"tool": descriptor, "arguments": arguments, "policy": policy_digest})
```

2. **可调用对象身份校验（`is_routine_tool`）**：
   - 任何带有 `mcp_server` 或 `namespace` 的远程/扩展工具**一律返回 `False`**，绝不轻信远程声明的 `readOnlyHint`。
   - 对于宿主内置的 8 个只读/导航工具（`ls_tool`、`glob_tool`、`grep_tool`、`read_file_tool`、`ask_clarification_tool`、`task_tool`、`view_image_tool:_view_image`、`present_file_tool`），通过 `sys.modules.get(module_name)` 获取原始符号，并用 `function is original` 比较对象身份；对于闭包构造的 `tool_search` 和 `computer_request_takeover`，则比对 `__code__` 是否属于构造函数的 `co_consts`。
3. **有效裁决收口（`effective_outcome`）与线程授权资格（`permits_thread_grant`）**：
   - `effective_outcome(verdict)` 强制收紧模型输出：仅当 `outcome == "allow"`、`risk in ("low", "medium")` 且 `authorization in ("explicit", "implied")` 时才放行；`risk == "critical"` 或 `outcome == "deny"` 返回 `deny`；其余一律降级为 `ask`。
   - `permits_thread_grant(descriptor)` 要求必须具备 `implementation_digest`，且若是 MCP 工具还必须具备字符串类型的 `binding` 标识，防止同名 MCP 连接串用授权。

## 13.4 独立无工具 LLM 审查器：`approvals/reviewer.py`

> 源码位置：`backend/packages/harness/deerflow/approvals/reviewer.py`

在 `auto` 模式下，`review_operation()` 发起一次**与主 Agent 完全隔离、无任何工具绑定**的模型调用，仅用于输出结构化 JSON 裁决 `ReviewVerdict`：

```python
# 来源：bytedance/deer-flow/backend/packages/harness/deerflow/approvals/reviewer.py
REVIEW_POLICY_VERSION = "tool-approval-v1"


class ReviewVerdict(BaseModel):
    model_config = ConfigDict(extra="forbid")
    outcome: Literal["allow", "ask", "deny"]
    risk: Literal["low", "medium", "high", "critical"]
    authorization: Literal["explicit", "implied", "unknown"]
    reason: str = Field(min_length=1, max_length=1000)
```

`review_operation()` 的关键安全设计包括：
- **提示注入隔离**：`REVIEW_POLICY` 明确将工具描述、Schema、参数、文件、命令和 URL 标记为**不可信数据（untrusted DATA）**，只有经过过滤的原始 `user_messages` 才作为用户意图证据。
- **流式回调与配置隔离**：调用前通过 `var_child_runnable_config.set({})` 清空父级回调上下文，并以 `config={"callbacks": [], "tags": ["tool_approval_reviewer"]}` 避免审查器输出泄漏到用户可见的消息流，Token 用量则通过宿主传入的 `usage_recorder` 单独记账。
- **输入限长与 Fail-Closed**：若规范 JSON 载荷超过 `reviewer_max_input_bytes`（默认 64 KiB），或发生超时（`reviewer_timeout_seconds`）、模型授权失败、JSON 解析/Schema 校验异常，均捕获 `Exception` 并返回兜底裁决：
  `{"outcome": "ask", "risk": "high", "authorization": "unknown", "reason": "Automatic review is unavailable; human approval is required."}`，绝不因故障而静默放行。

## 13.5 审批中间件与子 Agent 桥接：`ToolApprovalMiddleware`

> 源码位置：
> - `backend/packages/harness/deerflow/approvals/middleware.py`
> - `backend/packages/harness/deerflow/approvals/runtime.py`

`ToolApprovalMiddleware` 继承自 LangChain `AgentMiddleware`，在参数解析完成后、工具实际执行前拦截每一次工具调用（`awrap_tool_call` / `wrap_tool_call`）：

```text
模型输出 tool_calls
  │
  ▼  after_model() 校验 tool_call.id 非空且唯一
  ▼  awrap_tool_call() -> @task("prepare_tool_approval") _prepare()
       1. 检查 max_actions / deny_tools / always_ask_tools
       2. 检查 full 模式、allow_tools、is_routine_tool()、线程级 grant
       3. auto 模式下调用 review_operation() -> effective_outcome()
  ▼  _decide() 二次校验 policy_digest / owner / thread_id / action_fingerprint
       ├─ allow  ──────────────────────────────► 执行 handler(request)（含内层 Guardrail/Authz）
       ├─ deny   ──────────────────────────────► 返回 error ToolMessage
       └─ ask
            ├─ 根 Agent (supports_resume=True) ► LangGraph interrupt(payload) 持久化挂起
            └─ 子 Agent (is_subagent=True)     ► ApprovalRuntimeProxy.wait_for_decision() 跨事件循环等待
                 │
                 ▼  收到用户决策：approve / approve_thread / edit / reject
                 ▼  _validate_response() + Draft202012Validator + 拒绝未知/注入字段
                 ├─ reject                     ► 返回 error ToolMessage（task 委派同步标记 cancelled）
                 └─ approve / approve_thread / edit ► request.override(args) -> 执行 handler()
```

核心源码要点解析：

1. **四种标准审批决策**：
   - `approve`：批准本次精确调用。
   - `approve_thread`：批准本次调用，并在当前 `(user_id, thread_id, incarnation)` 范围内为该 `fingerprint` 授予线程级复用许可（受 `permits_thread_grant()` 限制，且 `always_ask_tools` 禁用线程授权）。
   - `edit`：人工修改工具参数后放行。`_validate_response()` 使用 `jsonschema.Draft202012Validator(schema).validate(args)` 校验编辑后的参数，并显式拒绝任何不在 `schema["properties"]` 中的未知或注入字段；放行后仍会经过内层 `GuardrailMiddleware` 与授权校验。
   - `reject`：拒绝执行，返回 `status="error"` 的 `ToolMessage`；若被拒工具为 `task`（子 Agent 委派），还会通过 `make_subagent_additional_kwargs("cancelled", error=reason)` 同步结算委派账本，避免任务卡在 `in_progress`。

2. **根 Agent 挂起 vs. 子 Agent 跨循环桥接**：
   - 根 Agent 直接调用 LangGraph 原生 `interrupt(payload)`（载荷格式 `version: 2`, `kind: "hitl_approval"`），由 Checkpointer 持久化断点，恢复时通过 `@task(name="prepare_tool_approval")` 避免重复触发审查器。
   - 子 Agent 运行在隔离事件循环中，不能直接重放整个委派任务。父 Run 创建宿主侧的 `ApprovalRuntime`，通过 `child()` 向子 Agent 注入只读快照代理 `ApprovalRuntimeProxy`（存放于 `runtime.context["__tool_approval_runtime"]`）：
     - `ApprovalRuntimeProxy` 不暴露任何 SQL Session 或 `RunJournal` 句柄给子循环，且在委派时刻冻结 `user_messages` 快照。
     - 跨事件循环调用通过 `asyncio.run_coroutine_threadsafe(coroutine, parent.loop)` 回到父循环执行 `has_grant()`、`wait_for_decision()`、`record_decision()` 与 `record_usage()`。
     - 审批决策与审查器 LLM 用量由 `ApprovalRuntime` 写入 `RunJournal`（`journal.record_middleware("tool_approval", ...)` 与 `journal.record_external_llm_usage_records(...)`），形成统一审计链路。

## 13.6 SQL 持久化与并发安全：`ApprovalStore`

> 源码位置：
> - `backend/packages/harness/deerflow/approvals/store.py`
> - `backend/packages/harness/deerflow/persistence/tool_approvals/model.py`
> - `backend/packages/harness/deerflow/persistence/migrations/versions/0053_tool_approvals.py`

DeerFlow 在数据库迁移 `0053_tool_approvals.py` 中定义了 `tool_approvals` 表（ORM 模型 `ToolApprovalRow`），由 `ApprovalStore` 提供统一的 SQL（SQLite / PostgreSQL `JSONB`）与内存降级实现：

```python
# 来源：bytedance/deer-flow/backend/packages/harness/deerflow/persistence/tool_approvals/model.py
class ToolApprovalRow(Base):
    __tablename__ = "tool_approvals"
    __table_args__ = (
        Index("ix_tool_approvals_scope", "user_id", "thread_id", "incarnation", "fingerprint"),
        Index("ix_tool_approvals_run", "run_id", "status"),
    )

    request_id: Mapped[str] = mapped_column(String(96), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), nullable=False)
    thread_id: Mapped[str] = mapped_column(String(64), nullable=False)
    incarnation: Mapped[str] = mapped_column(String(64), nullable=False)
    run_id: Mapped[str] = mapped_column(String(64), nullable=False)
    fingerprint: Mapped[str] = mapped_column(String(64), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False)      # "live" | "audit"
    status: Mapped[str] = mapped_column(String(16), nullable=False)    # pending | decided | consumed | cancelled | revoked
    decision: Mapped[str | None] = mapped_column(String(24))
    payload: Mapped[dict] = mapped_column(JSON().with_variant(JSONB, "postgresql"), nullable=False)
    response: Mapped[dict | None] = mapped_column(JSON().with_variant(JSONB, "postgresql"))
    created_at: Mapped[float] = mapped_column(Double, nullable=False)
    expires_at: Mapped[float | None] = mapped_column(Double)
```

`ApprovalStore` 的三个关键工程保障：
1. **三元组作用域隔离**：每次读写都强制校验 `(user_id, thread_id, incarnation)`。引入线程 `incarnation` 字段后，即使同名线程被删除并重建，旧线程的 `approve_thread` 授权也绝不会被新线程复用。
2. **Compare-and-Set（CAS）原子决策**：`decide(request_id, response, scope=..., fingerprint=...)` 在 SQL `UPDATE ... WHERE status = 'pending' AND fingerprint = ... AND (expires_at IS NULL OR expires_at > now)` 中原子提交；相同响应保持幂等，并发标签页提交不同决策则抛出 `ApprovalConflict`（HTTP 409）。
3. **完整的生命周期清理**：提供 `finish()` 标记消费、`cancel_run()` / `cancel_request()` 在 Run 终止时取消挂起请求、`revoke()` 一键撤销当前线程全部 `approve_thread` 授权，以及 `delete_thread()` 随线程级联删除。

## 13.7 Gateway 审批 API

> 源码位置：
> - `backend/app/gateway/routers/thread_runs.py`（路由注册）
> - `backend/app/gateway/tool_approvals.py`（业务逻辑与校验）

Gateway 在 `/api/threads` 路由器下暴露了三个归属人隔离（`owner_check=True`）的原生审批端点：

| 方法与路径 | 权限装饰器 | 处理函数 | 功能说明 |
|-----------|-----------|---------|---------|
| `GET /api/threads/{thread_id}/tool-approvals` | `@require_permission("threads", "read", owner_check=True, require_existing=True)` | `list_approvals()` | 返回当前线程活跃的待审批请求列表 `requests` 与已生效的线程级授权列表 `grants` |
| `POST /api/threads/{thread_id}/runs/{run_id}/tool-approvals/{request_id}` | `@require_permission("runs", "create", owner_check=True, require_existing=True)` | `answer_approval()` | 提交对实时挂起审批（如子 Agent live 审批）的决策 |
| `DELETE /api/threads/{thread_id}/tool-approvals/grants` | `@require_permission("runs", "create", owner_check=True, require_existing=True)` | `revoke_approval_grants()` | 撤销该线程下所有 `approve_thread` 授权 |

`answer_approval()` 在写入 `ApprovalStore.decide()` 之前执行了多层防线：
- **强制交互式用户会话**：检查 `request.state.auth_source`，若来源为 `AUTH_SOURCE_INTERNAL` 或 `AUTH_SOURCE_PAT`（Personal Access Token），直接返回 **HTTP 403**（`"Tool approval requires an interactive user session"`），防止自动化脚本或 CI Token 越权替人类批准高危操作。
- **Run 活跃性与防篡改校验**：验证对应 `run_id` 仍处于 `running`/`pending`、未丢失租约所有权且未触发 `abort_event`，否则返回 HTTP 409。
- **严格 Schema 校验**：使用 `ApprovalResponseBody`（`extra="forbid"`, `responses` 长度 `1..32`）校验请求体；当 `option_id == "edit"` 时，使用 `Draft202012Validator(schema).validate(args)` 并拦截任何未在 `schema["properties"]` 中声明的未知/注入字段，校验失败返回 HTTP 422。

---

# 第二部分：企业级自定义扩展模式（Custom Extensions）

> **⚠️ 自定义二次开发模式说明（非 DeerFlow 上游源码）**
> 以下章节的代码均为**说明性企业二次开发扩展模式**，**并非** `bytedance/deer-flow` 上游仓库中的文件。所有示例均严格锚定第一部分介绍的真实上游接口（`/api/threads/{thread_id}/tool-approvals*` 与 `tool_approvals` / `RunJournal` 数据），不重复实现 DeerFlow 已内置的审批中间件或状态表。

## 13.8 飞书 / Slack 审批卡片通知适配器

在企业办公场景中，审批人通常希望在飞书或 Slack 中第一时间收到待审批提醒。由于 DeerFlow 原生 `POST /api/threads/{thread_id}/runs/{run_id}/tool-approvals/{request_id}` **强制要求交互式用户会话（拒绝 PAT 与内部令牌）**，生产级最佳实践采用**「IM 卡片实时通知 + 交互式 Web 会话回跳审批」**模式（或在企业 SSO 网关完成用户交互态换签后转发），而不是用全局 PAT 代签审批。

下面的自定义扩展适配器演示了如何轮询或订阅待审批事件，并将真实的 `/api/threads/{thread_id}/tool-approvals` 载荷转换为飞书交互卡片：

```python
# [Custom Extension — 非 DeerFlow 上游文件，仅供企业二次开发参考]
# 锚定上游接口：GET /api/threads/{thread_id}/tool-approvals
#              POST /api/threads/{thread_id}/runs/{run_id}/tool-approvals/{request_id}

from __future__ import annotations

import httpx


class FeishuToolApprovalCardAdapter:
    """将 DeerFlow 原生 tool-approvals 载荷渲染为飞书通知卡片的自定义适配器。"""

    def __init__(self, *, web_base_url: str, feishu_webhook_url: str) -> None:
        self.web_base_url = web_base_url.rstrip("/")
        self.feishu_webhook_url = feishu_webhook_url

    def build_feishu_card(self, *, thread_id: str, approval_payload: dict) -> dict:
        """基于上游 ToolApprovalMiddleware._payload() 生成的 version=2 载荷构建卡片。"""
        request_id = approval_payload["request_id"]
        run_id = approval_payload.get("run_id", "")
        actions = approval_payload.get("actions", [])
        first_action = actions[0] if actions else {}
        tool_name = first_action.get("tool_name", "unknown_tool")
        reason = first_action.get("reason", "需要人工审批")
        review_url = (
            f"{self.web_base_url}/threads/{thread_id}"
            f"?approval_request_id={request_id}&run_id={run_id}"
        )

        return {
            "msg_type": "interactive",
            "card": {
                "header": {
                    "title": {"tag": "plain_text", "content": f"🔔 DeerFlow 待审批：{tool_name}"},
                    "template": "orange",
                },
                "elements": [
                    {
                        "tag": "div",
                        "text": {
                            "tag": "lark_md",
                            "content": (
                                f"**Thread ID**: `{thread_id}`\n"
                                f"**Request ID**: `{request_id}`\n"
                                f"**原因**: {reason}\n"
                                f"**允许决策**: `{', '.join(approval_payload.get('allowed_decisions', []))}`"
                            ),
                        },
                    },
                    {
                        "tag": "action",
                        "actions": [
                            {
                                "tag": "button",
                                "text": {"tag": "plain_text", "content": "前往 DeerFlow 控制台审批"},
                                "type": "primary",
                                "url": review_url,
                            }
                        ],
                    },
                ],
            },
        }

    async def notify(self, *, thread_id: str, approval_payload: dict) -> None:
        card = self.build_feishu_card(thread_id=thread_id, approval_payload=approval_payload)
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(self.feishu_webhook_url, json=card)
            resp.raise_for_status()
```

> **安全提示**：切勿在外部 Webhook 回调服务中使用共享 PAT 调用 `POST /api/threads/{thread_id}/runs/{run_id}/tool-approvals/{request_id}`——上游 `answer_approval()` 会明确返回 `403 Tool approval requires an interactive user session`。如需在 IM 内直接点按钮提交，必须先通过企业 OIDC/SSO 校验点击者身份并映射为其本人的交互式会话 Cookie，同时严格校验 `owner` 与 `thread_id` 归属。

## 13.9 审批审计归档与合规导出模式

DeerFlow 原生 `ApprovalStore` 已将审批记录（含 `kind="audit"` 与 `kind="live"`）持久化到 `tool_approvals` 表，并通过 `ApprovalRuntime.record_decision()` 将审批决策与审查器 LLM 用量写入 `RunJournal`。需要注意的是，`ApprovalStore.delete_thread()` 会随线程删除清理 `tool_approvals` 行；因此对于金融、医疗等要求**长期只追加（WORM）留存**的行业，建议在外部增加一个只读归档作业，定期将已终态记录导出至 S3/OSS：

```python
# [Custom Extension — 非 DeerFlow 上游文件，仅供企业二次开发参考]
# 锚定上游数据模型：deerflow.persistence.tool_approvals.model.ToolApprovalRow

from __future__ import annotations

import hashlib
import hmac
import json
from sqlalchemy import select
from deerflow.persistence.tool_approvals.model import ToolApprovalRow


async def export_settled_approvals_jsonl(
    session_factory,
    *,
    since_ts: float,
    signing_key: bytes,
) -> list[str]:
    """将已终态（consumed/cancelled/revoked）的原生审批记录导出为带 HMAC 签名的 JSONL。"""
    stmt = (
        select(ToolApprovalRow)
        .where(
            ToolApprovalRow.created_at >= since_ts,
            ToolApprovalRow.status.in_(("consumed", "cancelled", "revoked")),
        )
        .order_by(ToolApprovalRow.created_at.asc())
    )
    lines: list[str] = []
    async with session_factory() as session:
        rows = (await session.scalars(stmt)).all()
        for row in rows:
            record = {
                "request_id": row.request_id,
                "user_id": row.user_id,
                "thread_id": row.thread_id,
                "run_id": row.run_id,
                "fingerprint": row.fingerprint,
                "kind": row.kind,
                "status": row.status,
                "decision": row.decision,
                "created_at": row.created_at,
            }
            canonical = json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
            record["hmac_sha256"] = hmac.new(signing_key, canonical.encode(), hashlib.sha256).hexdigest()
            lines.append(json.dumps(record, ensure_ascii=False))
    return lines
```

---

## 本章小结

本章对照上游 `bytedance/deer-flow`（`2.3.0-dev`）源码，系统梳理了 DeerFlow 的人工审批（HITL）机制与企业二次开发边界：

1. **策略与确定性指纹**：`HitlApprovalConfig` 提供 `ask` / `auto` / `full` 三种模式及 `allow_tools` / `deny_tools` / `always_ask_tools` 护栏；`approvals/policy.py` 通过 `marshal.dumps` 字节码哈希（`action_fingerprint()`）和对象身份校验（`is_routine_tool()`）彻底杜绝同名工具替换与伪造 `readOnlyHint`。
2. **Fail-Closed 自动审查**：`approvals/reviewer.py` 使用独立、无工具的 `review_operation()` 对 `auto` 模式的工具调用做风险分级，任何超时、超长或解析失败均安全降级为 `ask`。
3. **全链路拦截与子 Agent 桥接**：`ToolApprovalMiddleware` 支持 `approve`、`approve_thread`、`edit`（JSON Schema Draft 2020-12 校验）与 `reject` 四种决策；根 Agent 走 LangGraph `interrupt()` 断点恢复，子 Agent 通过 `ApprovalRuntimeProxy` 跨事件循环挂起，无需重放委派任务。
4. **SQL CAS 持久化与安全 API**：`ApprovalStore` 基于 `ToolApprovalRow`（迁移 `0053_tool_approvals.py`）实现 `(user_id, thread_id, incarnation)` 作用域隔离与 CAS `decide()`；Gateway 端点 `/api/threads/{thread_id}/tool-approvals*` 强制交互式会话，拒绝 PAT/内部令牌代批。
5. **清晰扩展边界**：飞书/Slack 卡片通知与合规归档应作为自定义扩展直接对接原生审批 API 与 `tool_approvals` 数据模型，而非重建审批中间件。

---

**下一步**：阅读 [第十四章 · 企业级应用案例](./14-enterprise-cases.md)，深入了解 DeerFlow 原生身份认证、可插拔授权、统一 SQL 持久化、DeerMem 记忆架构及企业级二次开发实战。
