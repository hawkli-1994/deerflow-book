# 第十六章 · 全栈插件体系与 Capability Center

> **本章目标**：
> 1. 理解 DeerFlow 2.1–2.3 平台扩展层的双轨分工：**运维部署级全栈插件（`deerflow_extension_api`）** 与 **面向用户的 Capability Center**
> 2. 掌握 `deerflow_extension_api`（上游 `0.2.16`）核心契约：`PluginContribution`、`BrowserModule`、`BrowserAssets`、`BackendAction`、`ModelTool`、`PluginToolResult` 与 `context.agent_runs`
> 3. 深入全栈插件的发现路由、资源快照（`inline-v1` / `assets-v1`）、生命周期与安全边界，并基于官方示例完成端到端全栈插件构建与注册
> 4. 掌握 Capability Center 的目录规范（`PluginManifest`）、适配器注册（`CapabilityAdapter` / `deerflow.capabilities.business`）以及个人与平台 MCP/Skill/Plugin 的权限隔离模型

---

## 16.1 架构总览：全栈插件与 Capability Center 的双轨分工

进入 DeerFlow 2.1–2.3 后，平台的扩展需求分化为两类截然不同的角色与信任边界：

1. **运维部署级全栈插件（Full-Stack Plugins）**：由平台运维或二次开发团队以 Python Wheel 包的形式安装到 Gateway 进程中，通过独立的契约包 `deerflow_extension_api` 向宿主注册**前端浏览器视图**、**鉴权后端动作（Backend Action）**、**模型工具（Model Tool）**乃至 **Agent 运行控制（`context.agent_runs`）**。
2. **Capability Center（能力中心）**：面向终端用户与管理员的**发现与配置层**，叠加在既有的 MCP、Lark CLI、Skill、Computer Use 与内置商业集成之上，提供统一目录、分类筛选与安全投影，**不引入第二套凭据库、后台插件守护进程或远程应用市场**。

```
┌────────────────────────────────────────────────────────────────────────────┐
│                        Browser (Workspace UI / React)                      │
│  ┌────────────────────────────────┐  ┌──────────────────────────────────┐  │
│  │ core/extensions/ (插件承载层)   │  │ Capability Center (能力中心)      │  │
│  │ • GET /api/plugins             │  │ • Platform provided / My plugins │  │
│  │ • inline-v1 (Blob) / assets-v1 │  │ • Extensions 只读状态页          │  │
│  │ • Page / ConversationAction    │  │ • plugin-adapters.tsx            │  │
│  │ • ArtifactPreview / @Mention   │  │                                  │  │
│  └───────────────┬────────────────┘  └────────────────┬─────────────────┘  │
└──────────────────┼────────────────────────────────────┼────────────────────┘
                   │ /api/plugins/*                     │ /api/capabilities/*
                   │ (Session + CSRF + Viewer Header)   │ /api/mcp/personal/config
┌──────────────────▼────────────────────────────────────▼────────────────────┐
│                       Gateway API (Port 8001) — FastAPI                    │
│  ┌────────────────────────────────┐  ┌──────────────────────────────────┐  │
│  │ routers/plugins.py             │  │ routers/capabilities.py          │  │
│  │ • 发现 / 模块 / 静态资产 / 动作 │  │ • GET /catalog                   │  │
│  │ • 两层授权: plugin_action      │  │ • GET /installations/{adapter}   │  │
│  │ • 256 KiB / 30s 熔断           │  │ • POST /installations            │  │
│  └───────────────┬────────────────┘  └────────────────┬─────────────────┘  │
│                  │                                    │                    │
│  ┌───────────────▼────────────────┐  ┌────────────────▼─────────────────┐  │
│  │ deerflow/extensions/           │  │ gateway/capabilities.py          │  │
│  │ • loader.py / registry.py      │  │ • AdapterRegistry                │  │
│  │ • browser_assets.py (SHA-256)  │  │   - MCPAdapter / BusinessAdapter │  │
│  │ • plugin_tools.py              │  │   - LarkAdapter / SkillsAdapter  │  │
│  └───────────────┬────────────────┘  │   - ComputerUseAdapter           │  │
│                  │                   └────────────────┬─────────────────┘  │
└──────────────────┼────────────────────────────────────┼────────────────────┘
                   │ 零宿主私有导入                       │ 复用既有服务与配置
┌──────────────────▼────────────────┐  ┌────────────────▼───────────────────┐
│ deerflow_extension_api (v0.2.16)  │  │ deerflow/capabilities/             │
│ • PluginContribution              │  │ • builtin.json + PluginManifest    │
│ • BrowserModule / BrowserAssets   │  │ • business.py (DingTalk/WeCom/     │
│ • BackendAction / ModelTool       │  │   HubSpot 隔离 stdio MCP 启动器)    │
│ • PluginToolResult / AgentRuns    │  │ • 个人 mcp.json vs extensions_config│
└───────────────────────────────────┘  └────────────────────────────────────┘
```

两者的核心设计边界对比如下：

| 维度 | 全栈插件（`deerflow_extension_api`） | Capability Center（`deerflow.capabilities`） |
|------|--------------------------------------|---------------------------------------------|
| **安装主体** | 运维人员通过 Python 包 + 重启 Gateway 安装 | 管理员（`scope: deployment`）或普通用户（`scope: user`）在 Web UI 配置 |
| **代码执行** | 受信任的进程内 Python 代码 + 浏览器主页面 ES Module | 不加载可执行插件代码；仅编排现有 MCP / CLI / Skill / 原生服务 |
| **配置来源** | 仅部署侧静态配置（无在线覆盖写 API） | 平台配置 `extensions_config.json` + 个人配置 `.deer-flow/users/<user_id>/integrations/mcp.json` |
| **前端扩展** | 页面路由、对话动作、二进制制品预览、`@` Mention 候选 | 仅注册专用设置表单（`pluginSettingsAdapters`），复用目录画廊 |
| **源码锚点** | `backend/packages/extension-api/deerflow_extension_api/`、`backend/packages/harness/deerflow/extensions/`、`backend/app/gateway/routers/plugins.py` | `backend/packages/harness/deerflow/capabilities/`、`backend/app/gateway/capabilities.py`、`backend/app/gateway/routers/capabilities.py` |

---

## 16.2 `deerflow_extension_api` 公共契约剖析

### 16.2.1 独立零依赖契约包与版本演进

`deerflow_extension_api` 位于 `backend/packages/extension-api/`，其 `pyproject.toml` 明确声明 `dependencies = []`（纯 Python 3.12+ 标准库实现），确保外部扩展包无需依赖宿主内部私有模块即可开发与单测。

在上游 `2.3.0-dev` HEAD 中，`backend/packages/extension-api/pyproject.toml` 的包版本已演进至 **`0.2.16`**，其关键契约演进里程碑包括：

- **`0.2.6`**：引入 `ModelTool(..., response_format="content_and_artifact")` 与 `PluginToolResult`，支持模型工具返回结构化制品（`ToolMessage.artifact`）。
- **`0.2.7`**：确立完整全栈插件契约（`PluginContribution`、`ActionContext.interaction`、`AgentRuns.configuration_revision`），`docs/full-stack-plugins.md` 以此为基线。
- **`0.2.11`**：新增 `AgentRuns.import_artifact(thread_id, filename, content)`，支持向空闲线程安全导入内容寻址制品并同步至远端 Sandbox。
- **`0.2.16`（当前 HEAD）**：扩展至 22 个公共模块，涵盖 `ExecutionFence` 执行租约围栏、`configuration_evidence` 装配证据、`read_artifact` 原子只读快照以及 `capture_authority` 权限上限快照。

> **版本地板声明**：插件应通过 `@extension(...)` 装饰器及 `pyproject.toml` 声明所需的最低 `deerflow-extension-api` 版本；宿主在加载期发现版本不满足或 `registry.plugin(...)` 返回 `False`（旧宿主不支持）时，会执行按位回滚并记录来源诊断信息。

### 16.2.2 `PluginContribution` 与核心数据类

所有全栈插件均在 `install(registry, config)` 入口中构造一个不可变 `PluginContribution` 并调用 `registry.plugin(contribution)` 注册。以下是 `backend/packages/extension-api/deerflow_extension_api/plugins.py` 的核心定义：

```python
# backend/packages/extension-api/deerflow_extension_api/plugins.py

@dataclass(frozen=True)
class ActionContext:
    principal: ExtensionPrincipal
    settings: Mapping[str, SettingValue]
    agent_runs: AgentRuns | None = field(default=None, kw_only=True)
    # 宿主盖章的会话来源；模型工具与其他调用方默认关闭为 "other"
    interaction: Literal["session", "other"] = field(default="other", kw_only=True)


@dataclass(frozen=True)
class BackendAction:
    name: str
    handler: Callable[[Mapping[str, Any], ActionContext], Awaitable[Any]]


@dataclass(frozen=True)
class ToolContext(ActionContext):
    """宿主绑定的模型工具调用上下文；资源归属仍由插件依据 principal.user_id 校验。"""
    thread_id: str | None
    # 宿主从 Worker 运行时盖章的 run_id，严禁由工具入参传入
    run_id: str | None = field(default=None, kw_only=True)


@dataclass(frozen=True)
class PluginToolResult:
    """启用 content_and_artifact 模式时的模型可见文本 + 结构化 JSON 制品。"""
    content: str
    artifact: Mapping[str, Any] | None = None


@dataclass(frozen=True)
class ModelTool:
    name: str
    description: str
    input_schema: Mapping[str, Any]
    handler: Callable[[Mapping[str, Any], ToolContext], Awaitable[Any]]
    group: str = "extensions"
    response_format: Literal["content", "content_and_artifact"] = field(
        default="content", kw_only=True
    )
```

前端声明与聚合契约定义在同一文件中：

```python
# backend/packages/extension-api/deerflow_extension_api/plugins.py

@dataclass(frozen=True)
class BrowserModule:
    """自包含内联 ES Module（最大 512 KiB）；需要相对资源时请改用 BrowserAssets。"""
    module: str
    code: str
    public_fields: tuple[str, ...] = ()


@dataclass(frozen=True)
class BrowserAssets:
    """受信任安装包内的版本化静态资源清单与目录；清单中的相对路径仅针对 root 解析。"""
    module: str
    root: str | Path
    manifest: str = "ui_manifest.json"
    public_fields: tuple[str, ...] = ()


@dataclass(frozen=True)
class PluginContribution:
    """单一命名空间、单一 enabled 开关、可选非密配置项与前后端实现。"""
    namespace: str
    title: str
    description: str = ""
    enabled: bool = False
    fields: tuple[SettingsField, ...] = ()
    frontend: BrowserModule | BrowserAssets | None = None
    backend: tuple[BackendAction, ...] = ()
    api_version: int = 1
    tools: tuple[ModelTool, ...] = ()
```

几个极易忽略的契约约束值得重点关注：

1. **至少提供一项实现**：`PluginContribution` 必须具备全局唯一的 `namespace`，且 `frontend`、`backend`、`tools` 三者至少有一项非空。校验在注册前执行，失败时触发回滚。
2. **宿主托管 `enabled` 开关与配置投影**：`settings_contribution()` 会自动将 `SettingsField("enabled", "启用 / Enabled", "boolean", self.enabled)` 置于字段首位。非密部署字段默认仅后端可见，只有显式列入 `public_fields` 的字段才会下发给浏览器客户端。
3. **`interaction` 来源盖章**：仅当 Gateway 识别到真实浏览器 Session 鉴权且非内部主体（`request.state.auth_source == "session" and not principal.is_internal`）时，才会在 `ActionContext` 上盖章 `interaction="session"`；模型工具的 `ToolContext` 永不获得 `"session"`。涉及人工审批/复核的插件必须同时校验资源归属、精确版本并拒绝 `ToolContext`。
4. **内联 JSON Schema 约束**：`ModelTool.input_schema` 必须是内联 JSON Object Schema，**拒绝 `$ref` 引用解析**。工具名由命名空间派生并参与冲突检测：插件内部重名会直接触发严格校验失败；与宿主普通工具重名时遵循普通工具优先去重（ordinary-first deduplication），不影响其余工具加载。

### 16.2.3 结构化工具制品（`PluginToolResult`）

默认 `response_format="content"` 会将工具返回值 JSON 序列化为字符串。当工具需要向前端或下游传递独立结构化元数据时，应声明 `response_format="content_and_artifact"` 并返回 `PluginToolResult`：

```python
from deerflow_extension_api import ModelTool, PluginToolResult

async def search_docs(payload, context):
    return PluginToolResult(
        content="已从选定文档中检索到相关片段。",
        artifact={"documents": [{"title": "开发指南", "excerpt": "检索摘要"}]},
    )

tool = ModelTool(
    name="search",
    description="在选定文档中检索内容",
    input_schema={"type": "object", "properties": {"query": {"type": "string"}}},
    handler=search_docs,
    response_format="content_and_artifact",
)
```

宿主在挂载 `ToolMessage.artifact` 前执行严格校验：
- `content` 必须为 `str`，`artifact` 必须为 `None` 或所有嵌套键均为 `str` 的 JSON 对象（非字符串键直接拒绝，不隐式强转）。
- `content` 与 `artifact` **共享 64 KiB 的 UTF-8 JSON 输出上限**。
- 制品会被持久化并暴露给客户端，**严禁作为密钥存储**，且不会绕过原生 RAGFlow 的引用信任检查。
- 持久化 `batch_task` Worker 会在启动时固定（pin）Gateway 的扩展快照；重启恢复后的任务项使用新 Worker 的快照，而不会把 Python 快照序列化进持久化的 `execution_spec`。

---

## 16.3 `context.agent_runs`：受控的全量 Agent 运行编排

与仅执行单次有界模型调用的 `ModelInvoker` 不同，`deerflow_extension_api.agent_runs.AgentRuns` 是宿主可选绑定的**全量 Agent 运行控制协议**。通过它发起的运行完整经过 Gateway 的准入控制、Agent 装配、中间件链、工具授权、Checkpoint 持久化与取消机制。

### 16.3.1 获取句柄与权限边界

- **统一后端动作与模型工具**：直接读取 `context.agent_runs`（宿主不支持时为 `None`）。
- **自定义 FastAPI 扩展路由**：调用 `require_agent_runs(request).for_plugin("<namespace>")`（不支持时抛出 `NotImplementedError`）。

```python
from deerflow_extension_api import ActionContext

async def launch_research(payload, context: ActionContext):
    runs = context.agent_runs
    if runs is None:
        raise RuntimeError("当前宿主不支持 Agent 运行控制")
    thread_id = await runs.create_thread(assistant_id="researcher")
    run = await runs.start(
        thread_id=thread_id,
        input={"messages": [{"role": "user", "content": payload["prompt"]}]},
        idempotency_key=payload["operation_id"],
    )
    return {"thread_id": run.thread_id, "run_id": run.run_id}
```

**核心安全不变量**（源码见 `backend/packages/extension-api/deerflow_extension_api/agent_runs.py` 与 `backend/docs/extension-agent-runs.md`）：

1. **不可伪造主体**：句柄由 Gateway 从已鉴权请求状态绑定，插件无法传入任意 `user_id` 越权操作他人线程。
2. **仅限 Session 与本地免鉴权模式**：PAT（Personal Access Token）以及内部/IM 渠道凭据**刻意不授予** `agent_runs` 句柄，防止令牌吊销与委托边界失控。
3. **每次操作实时复验**：句柄不携带 Cookie 或 Bearer Token，仅保存进程内签发时的权限上限（ceiling）。每次调用都会重新加载当前用户记录、校验 `token_version`（密码重置/账号删除即失效）、对当前路由权限与原始上限取交集并校验线程归属。
4. **不可序列化与停机吊销**：句柄仅在当前 Gateway 生命周期有效，重启前由宿主统一吊销；长耗时多步编排（例如 A→B 交接）应由受监督的后台插件服务持有句柄并持久化 `thread_id`/`run_id`，而不要阻塞超过 30 秒的 Action/Tool 处理函数。

### 16.3.2 核心方法与高阶原语

| 方法 | 职责与关键约束 |
|------|----------------|
| `create_thread(assistant_id="lead_agent", thread_id=None, metadata=None)` | 创建归属当前用户的线程；指定 `thread_id` 时遵循幂等创建规则 |
| `start(thread_id, input, context=None, idempotency_key=None, execution_fence=None, artifact_imports=None)` | 启动或继续线程关联的 Agent；`input`/`context` 各限 256 KiB；拒绝外部注入 `system`/`developer` 消息；并发启动返回冲突而非隐式打断 |
| `get(thread_id, run_id)` / `wait(thread_id, run_id, timeout=60)` | 查询 `AgentRun` 状态或轮询等待终态（0.25s 起步退避至 4s，上限 3600s）；等待超时不取消远端运行，需显式调用 `cancel` |
| `get_state(thread_id)` / `resume(thread_id, resume, idempotency_key=None)` | 读取可变线程状态（含 `next`/`interrupts`）或提交显式 LangGraph 中断恢复响应；注意 `status=="success"` 时仍可能暂停在中断点，切勿盲目自动放行 |
| `configuration_revision(assistant_ids=[...], durable=False)` | 返回最多 32 个 Agent 及宿主声明式配置的 HMAC 不透明版本号，作为缓存失效前置守卫（不泄露密钥） |
| `configuration_evidence(thread_id, run_id)` | 返回该次运行在**实际装配期**记录的不可变证据（实际模型、数值参数、指令/工具/Skill/策略的带键版本），缺失时 fail-closed |
| `import_artifact(thread_id, filename, content)` | 向空闲线程的 `uploads` 目录导入不超过 2 MiB 的内容寻址文件，非挂载 Sandbox 通过租约原子同步，拒绝覆盖或符号链接 |
| `read_artifact(thread_id, path, expected_checkpoint_id=None)` | 持线程写锁并发保护下读取不超过 2 MiB 的常规输出文件快照，拒绝符号链接穿越；Checkpoint 不匹配返回 `412`，线程繁忙返回 `409` |
| `ExecutionFence(namespace, resource_id, holder_id, epoch)` | 依托宿主共享数据库 `extension_execution_leases` 表，在准入与取消事务内原子校验持有者、代际 `epoch` 与过期时间，防止脑裂写入 |

> **幂等键命名空间隔离**：Action/Tool 收到的句柄已自动绑定 `for_plugin(namespace)`，Gateway 还会进一步按 `(user_id, thread_id)` 隔离幂等键（长度 1–200 字符）；相同幂等键携带不同输入将触发 `AgentRunError(409)` 冲突。

---

## 16.4 插件发现、前端承载与安全边界

### 16.4.1 Gateway HTTP 路由与动作分发流水线

`backend/app/gateway/routers/plugins.py` 暴露了完整的插件发现、资源加载与动作执行端点：

| HTTP 路由 | 权限与缓存策略 | 职责 |
|-----------|----------------|------|
| `GET /api/plugins` | 已鉴权用户；`Cache-Control: private, no-store` | 返回已安装插件描述符、`viewer_id`、公开配置、声明的 `backend_actions`/`model_tools` 与文档元数据 |
| `GET /api/plugins/modules/{module}/{revision}.mjs` | 已鉴权用户；`private, no-store` + `X-Content-Type-Options: nosniff` | 提供 `inline-v1` 内联 ES Module 源码（校验 SHA-256 revision） |
| `GET /api/plugins/{namespace}/assets/{revision}/{path}` | 已鉴权用户；`private, max-age=31536000, immutable` + `Vary: Cookie, Authorization` + `nosniff` + `Content-Security-Policy: sandbox` | 提供 `assets-v1` 清单白名单内的不可变静态资源快照 |
| `POST /api/plugins/{namespace}/actions/{action_name}` | 已鉴权用户；校验 `x-deerflow-plugin-viewer` + 两层授权 + 256 KiB / 30s 熔断 | 执行已声明的后端动作 |
| `GET /api/plugins/diagnostics` | 仅管理员（`require_admin_user`）；`private, no-store` | 返回脱敏后的进程级扩展加载/启停诊断摘要 |

观察 `invoke_plugin_action()`（`backend/app/gateway/routers/plugins.py`）的执行顺序，可以看到极其严谨的防御纵深：

```
POST /api/plugins/{namespace}/actions/{action_name}
  │
  ├─ 1. resolve_principal(request) ──► 未鉴权返回 401
  ├─ 2. 校验请求头 x-deerflow-plugin-viewer ──► 账号切换陈旧视图返回 409
  ├─ 3. 解析已注册 namespace 与 action_name ──► 未知插件/动作返回 404
  ├─ 4. 读取部署侧 plugin_settings() ──► enabled != True 返回 403
  ├─ 5. authorize_plugin_action_for_request() ──► 拒绝返回 403（在读取 Body 之前！）
  ├─ 6. 流式读取请求体 ──► 超过 256 KiB 返回 413；非 JSON Object 返回 422
  └─ 7. asyncio.timeout(30) 调用 action.handler(payload, ActionContext)
        ├── AgentRunError ──► 透传对应 HTTP 状态码
        ├── TimeoutError  ──► 504
        ├── ValueError    ──► 422
        └── 其他异常       ──► 仅记异常类型日志，对外返回 502（防敏感信息泄露）
```

> **为什么授权检查放在流式读取 Body 之前？** 源码注释明确指出：先解析已注册动作名（保证未知动作保持 `404` 语义且授权目标是宿主已校验的合法名称），紧接着在消费请求体之前执行 `authorize_plugin_action_for_request()`，从而防止无权限调用方耗尽 256 KiB 输入预算或触发解析开销。

### 16.4.2 两种前端传输模式：`inline-v1` 与 `assets-v1`

| 特性 | `inline-v1`（`BrowserModule`） | `assets-v1`（`BrowserAssets`） |
|------|--------------------------------|--------------------------------|
| **打包形态** | 单个自包含 ES Module 字符串（上限 **512 KiB**） | 包内目录 + `ui_manifest.json`（仅允许 `schema_version`、`entry`、`files` 三个键） |
| **相对导入与资源** | 不支持相对导入与 `import.meta.url` | 支持相对静态/动态 `import` 与 `new URL(..., import.meta.url)` |
| **浏览器加载机制** | 鉴权 `fetch` 下载后创建临时 `Blob URL` 导入并立即释放（CSP 需允许 `script-src blob:`） | 插入带 `crossorigin="use-credentials"` 的原生 `<script type="module">`（30s 等待超时） |
| **资源限额与快照** | 单模块 512 KiB，响应 `private, no-store` | 启动期全量内存快照 + SHA-256 revision：清单 ≤ **64 KiB**、文件 ≤ **256 个**、单文件 ≤ **4 MiB**、插件总量 ≤ **16 MiB** |
| **安全防护** | 仅允许 `text/javascript` + `nosniff` | 拒绝符号链接（含 `root` 本身）、点文件、路径穿越、HTML/可执行文件；所有资产响应附加 `Content-Security-Policy: sandbox` 防止 SVG 直链执行脚本 |

### 16.4.3 浏览器端四大扩展插槽

无论使用 `inline-v1` 还是 `assets-v1`，入口 ES Module 均需导出 `apiVersion: 1` 的默认对象，可按需声明以下四类扩展面：

1. **页面视图（`surfaces`）**：声明 `{ id, slot: "page", title, mount(root, context), navigation?: { label, labelZh?, icon? } }`。宿主自动生成 `/workspace/extensions/{namespace}/{id}` 路由。`mount` 必须同步执行并返回 `{ dispose() }`；`context` 提供 `locale`、公开 `settings`、`signal`（`AbortSignal`）、命名空间绑定的 `callBackend`、可选的 `requestBackend(path, options)`（用于访问 `/api/extensions/` 路由，拒绝外域/穿越/重定向且写操作不重试）以及 `openConversation(threadId)`。
2. **对话动作（`conversationActions`）**：扩展普通/自定义 Agent 对话工具栏与侧边栏菜单（不替换原生导出或通知）。宿主提供经过既有导出净化器处理的 `latestVisibleAnswer` 与 `conversationText`。工厂函数与可用性回调**必须同步**，返回 Promise 会被宿主拒绝并吞掉异常，且每个插件包裹在独立错误边界内。
3. **二进制制品预览（`artifactPreviews`）**：声明 `[{ id, extensions, mount }]`（每渲染器 1–32 个小写无点后缀，每模块最多 16 个渲染器），用于渲染内置文本/媒体查看器不支持的格式（如 `xlsx`、`docx`、`pptx`）。宿主将根节点挂入 Shadow DOM，`readFile()` 通过当前对话的鉴权制品路由流式读取（上限 **25 MiB**），并可选提供内存态 `getReadingState()` / `saveReadingState(state)`。
4. **输入框 `@` 候选提供者（`mentionProviders`）**：无需自建编辑器即可向原生 `@` 菜单与移动端选择器注入候选项（每模块最多 8 个 provider，全局按安装顺序检索前 16 个，每个最多 50 条结果）。宿主内置 **150 ms 防抖**、256 字符查询截断、**3 秒超时**与陈旧响应丢弃；选中后随用户消息的 `additional_kwargs.extension_mentions` 提交（最多 16 个不同引用）。**所有 mention 元数据均视为用户输入而非授权凭证**，后端必须重新校验对象权限。

### 16.4.4 授权集成与信任边界

当 `config.yaml` 中开启 `authorization.enabled: true` 时，插件体系接入两层授权（`deerflow.authz.plugin_targets`）：

| 入口点 | `resource` | `action` | `target` | RBAC 策略键 |
|--------|------------|----------|----------|-------------|
| 已注册后端动作 | `plugin_action` | `invoke` | `<namespace>/<action-name>` | `plugin_actions` |
| 企业级管理路由 | `plugin_management` | `read` / `write` | `<namespace>/permissions.read` / `<namespace>/permissions.write` | `plugin_management` |

自定义扩展路由（`/api/extensions/*`）不受动作分发器自动拦截，需在路由函数内显式调用 `arequire_plugin_management(request, namespace, scope="read" | "write")`（同步端点使用 `require_plugin_management`），并手动捕获 `PermissionError` 转换为 HTTP `403`（Gateway 未安装全局 `PermissionError` 处理器，直接逃逸会变成 `500`）。

此外，针对**中间件声明的工具（`middleware.tools`）**：开启授权时，宿主会在中间件栈装配后收集所有声明工具，并应用与普通工具一致的 `tools` 策略；被拒绝的工具不会原地修改扩展提供的中间件实例，而是替换为保留实例状态的独立浅拷贝。

> **⚠️ 核心安全声明**：**浏览器与 Python 插件均属于受信任的运维安装代码**。Shadow DOM 仅隔离 CSS 样式而非安全沙箱；浏览器模块运行在主页面上下文且共享模块级作用域（切勿在模块级全局变量中缓存跨账号的用户私有数据）。

---

## 16.5 实战：构建并注册一个全栈 DeerFlow 插件

上游仓库 `examples/deerflow-extension-bookmarks/` 提供了完整的全栈插件参考实现（收藏对话回复、独立“My bookmarks”页面、后端 SQLite 存储与模型检索工具）。其典型包目录如下：

```
deerflow-extension-bookmarks/
├── pyproject.toml                       # 声明 deerflow-extension-api>=0.2.7 与 entry_points
└── deerflow_extension_bookmarks/
    ├── __init__.py                      # install(registry, config) + PluginContribution
    ├── deerflow-extension.json          # Capability Center 展示的本地化用途与文档说明
    ├── ui_manifest.json                 # assets-v1 清单（schema_version / entry / files）
    └── static/dist/
        ├── index.mjs                    # 导出 apiVersion: 1, surfaces, conversationActions
        └── styles.css
```

### 16.5.1 `ui_manifest.json` 资源清单

```json
{
  "schema_version": 1,
  "entry": "static/dist/index.mjs",
  "files": [
    "static/dist/index.mjs",
    "static/dist/styles.css"
  ]
}
```

### 16.5.2 Python 端注册 `PluginContribution`

下面提炼自 `examples/deerflow-extension-bookmarks/deerflow_extension_bookmarks/__init__.py`，展示如何在一个插件中同时注册前端资源、后端动作与模型工具，并在每一次数据访问中强制施加 `principal.user_id` 所有者过滤：

```python
import asyncio
from pathlib import Path
from deerflow_extension_api import extension
from deerflow_extension_api.plugins import (
    ActionContext,
    BackendAction,
    BrowserAssets,
    ModelTool,
    PluginContribution,
    ToolContext,
)
from deerflow_extension_api.settings import SettingsField


@extension(min_api_version="0.2.7")
def install(registry, config):
    storage_path = config.get("storage_path", "/var/lib/deerflow/bookmarks.db")
    store = Bookmarks(storage_path)

    async def save_bookmark(payload, ctx: ActionContext):
        # 始终使用宿主鉴权提供的 ctx.principal.user_id，严禁信任 payload 中的 user_id
        return await asyncio.to_thread(
            store.apply, "save", dict(payload), ctx.principal.user_id
        )

    async def search_bookmarks_tool(payload, ctx: ToolContext):
        return await asyncio.to_thread(
            store.apply, "search", dict(payload), ctx.principal.user_id
        )

    accepted = registry.plugin(
        PluginContribution(
            namespace="community.bookmarks",
            title="My bookmarks",
            description="Save and search important answers.",
            enabled=bool(config.get("enabled", False)),
            fields=(
                SettingsField("storage_path", "Storage path", "string", storage_path),
            ),
            frontend=BrowserAssets(
                module="bookmarks.v1",
                root=Path(__file__).parent,
                public_fields=(),  # 不向浏览器暴露服务器存储路径
            ),
            backend=(
                BackendAction("save", save_bookmark),
            ),
            tools=(
                ModelTool(
                    name="search_bookmarks",
                    description="Search the current user's saved bookmarks.",
                    input_schema={
                        "type": "object",
                        "properties": {"query": {"type": "string"}},
                        "required": ["query"],
                        "additionalProperties": False,
                    },
                    handler=search_bookmarks_tool,
                ),
            ),
        )
    )
    if not accepted:
        raise RuntimeError("当前 DeerFlow 宿主不支持全栈 PluginContribution 契约")
```

### 16.5.3 前端 ES Module 骨架（`static/dist/index.mjs`）

```javascript
export default {
  apiVersion: 1,
  module: "bookmarks.v1",
  surfaces: [
    {
      id: "list",
      slot: "page",
      title: "My bookmarks",
      navigation: { label: "My bookmarks", labelZh: "我的书签" },
      mount(root, context) {
        const container = document.createElement("div");
        container.textContent = "Loading...";
        root.replaceChildren(container);

        // 始终监听 context.signal，卸载或切换账号时中止挂起请求
        context.callBackend("search", { query: "" }).then((data) => {
          if (context.signal.aborted) return;
          container.textContent = `共 ${data.total} 条书签`;
        }).catch(() => {
          if (!context.signal.aborted) container.textContent = "加载失败";
        });

        return {
          dispose() {
            root.replaceChildren();
          },
        };
      },
    },
  ],
};
```

> **开发与部署提示**：无需重新编译宿主前端。将插件 Wheel 安装到 Gateway 运行环境并在配置中启用后，重启 Gateway 即可在 `/api/plugins` 与 Capability Center 的 **Extensions** 标签页中看到该插件；浏览器侧手动刷新后自动加载最新 SHA-256 revision 的静态资产。

---

## 16.6 Capability Center 架构与目录适配器

如果说全栈插件面向的是“**安装新代码**”，那么 Capability Center 面向的则是“**统一发现与治理已有生态能力**”。

### 16.6.1 职责所有权矩阵

根据 `docs/capability-center.md`，Capability Center 严格遵守**单一事实来源（Single Source of Truth）**原则，不复制凭据或状态：

| 关注点 | 唯一所有者（源码路径 / API） |
|--------|------------------------------|
| 目录清单与本地化元数据 | `backend/packages/harness/deerflow/capabilities/builtin.json` |
| 清单 Pydantic 校验模型 | `deerflow.capabilities.catalog.PluginManifest` |
| 安装与状态投影适配器 | `backend/app/gateway/capabilities.py`（`CapabilityAdapter` / `AdapterRegistry`） |
| 目录与安全发现 HTTP API | `backend/app/gateway/routers/capabilities.py` |
| 个人 MCP 配置与凭据 | `/api/mcp/personal/config` 与 `.deer-flow/users/<user_id>/integrations/mcp.json` |
| 平台共享 MCP 配置与缓存刷新 | 管理员专用 `/api/mcp/config` 与 `extensions_config.json` |
| Lark 账号授权 | `/api/integrations/lark` |
| Skill 归档、启停与用户存储 | `/api/skills`（复用相同可见性与 fail-open/fail-closed 策略） |
| Computer Use 状态与本地驱动安装 | `ComputerUseAdapter` + `deerflow.community.cua.status` |
| Agent 级别能力选择 | Agent 配置中的 `mcp_plugins` 与 `skills` 字段 |
| 前端集成专用表单 | `frontend/src/components/workspace/capabilities/plugin-adapters.tsx` |

### 16.6.2 `PluginManifest` 校验模型与目录 API

`backend/packages/harness/deerflow/capabilities/catalog.py` 使用 `ConfigDict(extra="forbid")` 严格校验 `builtin.json` 中的每一条目录项：

```python
# backend/packages/harness/deerflow/capabilities/catalog.py

class PluginManifest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal[1] = 1
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9.-]*$", max_length=128)
    version: str = Field(min_length=1, max_length=80)
    name: dict[str, str]
    description: dict[str, str]
    setup: dict[str, str]
    category: Literal["office", "knowledge", "research", "business", "development", "custom"]
    kind: Literal["mcp", "cli", "native"]
    adapter: str = Field(pattern=r"^[a-z][a-z0-9_-]*$")
    source: str                                  # 校验器强制 https:// 开头
    icon: str | None = None                      # 校验器强制 /images/plugins/ 下本地资产
    aliases: list[str] = Field(default_factory=list)
    auth_methods: list[Literal["none", "api_key", "oauth"]] = Field(default_factory=list)
    contributions: list[Literal["tools", "skills"]] = Field(default_factory=list)
    config_schema: dict[str, Any] = Field(default_factory=lambda: {"type": "object"})
```

`backend/app/gateway/routers/capabilities.py` 暴露三个精简端点：
- `GET /api/capabilities/catalog`：返回经 `load_catalog()` 校验后的目录列表（修改 `builtin.json` 后需在 `frontend/` 执行 `pnpm catalog:sync` 同步静态 Demo 快照）。
- `GET /api/capabilities/installations/{adapter}?scope=deployment|user|all`：按适配器（`mcp`、`business`、`lark`、`skills`、`computer_use`）独立拉取安全投影，单个集成异常不会拖垮其他卡片。投影结果**严禁包含** MCP 端点 URL、命令参数、环境变量、Header、OAuth 密钥或用户凭据映射；未执行实时连通性探测时 `health` 刻意保持 `"unknown"`。
- `POST /api/capabilities/installations`：统一安装分发入口，接收 `{ plugin_id, name, configuration, scope }`。`scope="deployment"` 强制管理员权限；`scope="user"` 仅对 `mcp` 与 `business` 适配器向普通登录用户开放，其余适配器仍需管理员权限。

新增自定义集成协议只需三步：实现 `CapabilityAdapter` 协议（`list_installations` / `install`）、在 `AdapterRegistry` 注册一次、需要专用表单时在前端 `pluginSettingsAdapters` 注册对应组件，无需在画廊代码中堆砌 `if/else` 分支。

### 16.6.3 内置商业适配器（`deerflow.capabilities.business`）

为了在不引入独立微服务或外部运行时的前提下开箱即用常见企业工具，DeerFlow Harness 内置了 `backend/packages/harness/deerflow/capabilities/business.py`，依托既有 **stdio MCP 生命周期**提供三款零依赖商业集成：

| 内置插件 | 所需凭据环境变量 | 暴露工具 |
|----------|------------------|----------|
| **DingTalk 群机器人通知** | `DEERFLOW_DINGTALK_ACCESS_TOKEN`、`DEERFLOW_DINGTALK_SIGN_SECRET`（HMAC-SHA256 加签） | `send_message`（text / markdown，上限 2048 UTF-8 字节） |
| **WeCom 企微群机器人通知** | `DEERFLOW_WECOM_WEBHOOK_KEY` | `send_message`（text 上限 2048 字节 / markdown 上限 4096 字节） |
| **HubSpot CRM** | `DEERFLOW_HUBSPOT_ACCESS_TOKEN` | `get_companies`（分页查询公司）、`create_contact`（按邮箱创建联系人） |

其安全设计堪称 stdio MCP 的典范：
1. **严格白名单隔离启动器**：`connection_config()` 生成的配置固定为：
   ```python
   {
       "type": "stdio",
       "command": sys.executable,
       "args": ["-I", "-m", "deerflow.capabilities.business", provider],
       "env": env,
       "enabled": True,
   }
   ```
   其中 `-I`（Python 隔离模式）忽略当前工作目录与 `PYTHONPATH` 注入。`is_bundled_connection()` 对 `command`、`args` 与 `env` 键集合做全等校验——**绝不信任目录元数据本身授予可执行权限**，任何试图篡改解释器、模块名或附加额外参数的配置都会被 MCP API 拒绝。
2. **防御性 HTTP 客户端**：`BusinessClient._request()` 固定官方 HTTPS 端点、禁用重定向（`follow_redirects=False`）、20 秒超时、2 MB 响应体上限、不做自动写重试；即使收到 HTTP 200 也会严格校验钉钉/企微 JSON 响应中的 `errcode == 0`；异常信息严格剥离含 Token 的 Webhook URL 与上游响应体。
3. **Python 环境迁移修复**：若部署迁移导致旧的 `sys.executable` 路径失效，启用连接时会返回指向当前解释器路径的定向错误提示；只需在 JSON 编辑器中仅替换 `command` 字段即可原地修复，保留安装 ID 与既有 Agent 绑定。

### 16.6.4 个人配置 vs 平台配置：权限边界与冲突治理

Capability Center 将界面清晰划分为 **Platform provided（平台提供）** 与 **My plugins（我的插件）** 两个区域，底层对应严格的存储与权限隔离：

| 维度 | 平台提供（Deployment Scope） | 个人配置（User Scope） |
|------|------------------------------|------------------------|
| **存储文件** | `extensions_config.json` | `.deer-flow/users/<user_id>/integrations/mcp.json`（原子写入 + 跨进程锁） |
| **管理 API** | 管理员专用 `/api/mcp/config` | 个人专用 `/api/mcp/personal/config`（禁止传入任意 `user_id`） |
| **环境变量展开** | 支持 `$ENV_VAR` 引用部署环境变量 | **仅按字面值存储**，禁止读取部署级环境变量 |
| **工具缓存** | 进程级共享 MCP 工具缓存 | **按次运行独立发现**，不进入全局共享缓存 |
| **普通用户允许的传输** | 仅管理员可写（支持任意 stdio / 内网 / OAuth） | 仅允许**公网 HTTP/SSE 端点**（运行时二次校验，禁重定向与环境代理）及**内置商业启动器** |
| **管理员降权保护** | 不适用 | 管理员保存的特权个人连接（如自定义 stdio）在每次发现及工具调用（含持久任务 submit/poll/cancel）前都会实时查询账户当前管理员身份；一旦降权、删除或查询失败立即阻断 |

在 **安装 ID 与 Agent 选择语义** 上，系统还内置了三项关键容错机制：
1. **非执行元数据与 ID 保真**：目录安装的 MCP Server 携带 `capability: {id, plugin_id, version}` 元数据（传输构建器忽略之），旧版客户端编辑配置时仍保留原有安装 ID；历史条目按 Server Key 确定性派生 ID 而不改写文件。
2. **安装 ID 冲突治理**：全量 Server（含禁用项与派生 ID）禁止重名冲突。历史配置若存在冲突，将在界面标记 `selectable: false` 与 `health: ambiguous`，显式选择了冲突项的 Agent 不会加载任何冲突连接；删除操作允许管理员逐条清理冲突条目，其余写操作在冲突修复前保持阻断。
3. **Agent 选择最小化扩展**：Agent 配置中 `mcp_plugins: null`（或省略）沿用“继承全部已启用 MCP”行为，`[]` 表示不选，列表表示按安装 ID 精确筛选。已删除或禁用的安装 ID 会保留在配置中而不静默放宽权限；Lead Agent、子 Agent 与持久批量任务均按 MCP 来源元数据过滤工具列表，绝不修改共享缓存。

---

## 本章小结

1. **双轨扩展架构**：全栈插件（`deerflow_extension_api`）解决运维部署级的深度代码与界面扩展，Capability Center 解决终端用户与管理员对 MCP/Skill/Lark/商业集成的统一发现与配置，两者职责与信任边界清晰分离。
2. **契约先行与零宿主私有导入**：`deerflow_extension_api`（v0.2.16）以纯标准库定义 `PluginContribution`、`BrowserModule`/`BrowserAssets`、`BackendAction`/`ModelTool`、`PluginToolResult` 与 `AgentRuns`，支持在不重新编译宿主前端的前提下交付完整全栈功能。
3. **纵深安全防御**：动作路由在读取 256 KiB 请求体之前即完成 `x-deerflow-plugin-viewer` 校验与两层授权；`assets-v1` 通过启动期 SHA-256 内存快照与 `CSP: sandbox` 阻断目录穿越与 SVG 脚本注入；`context.agent_runs` 仅向 Session 签发不可序列化委托句柄并每次操作实时复验权限上限。
4. **个人与平台能力隔离**：Capability Center 通过 `PluginManifest`、`CapabilityAdapter` 与 `deerflow.capabilities.business`（`-I` 隔离启动器）实现安全集成，并严格区分部署级 `extensions_config.json` 与用户级 `.deer-flow/users/<user_id>/integrations/mcp.json`，防止越权执行与凭据泄露。

---

**导航**：上一章 [第十五章 · 流式通信与实时渲染架构](./15-streaming-architecture.md) ｜ 下一章 [第十七章 · IM 渠道集成与定时任务调度](./17-im-channels-scheduled-tasks.md)
