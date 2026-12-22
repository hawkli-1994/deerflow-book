# 第十一章 · MCP Server 集成

> **本章目标**：
> 1. 掌握基于字典键控 `mcp_servers` 的 `extensions_config.json` Schema（`McpServerConfig` 与 `ExtensionsConfig`）
> 2. 理解 `MultiServerMCPClient` 参数构建（`build_server_params` / `build_servers_config`）、OAuth 认证与 `ConfigSignature` / `SharedResetMarker` 选择性缓存协调机制
> 3. 深入剖析 SQL 持久化后台长任务（`McpTaskService`）与多用户个人 MCP 实时权限校验（`personal_mcp_authority`）

## 11.1 什么是 MCP 与集成位置

MCP（Model Context Protocol）是一个开放协议，用于以标准化接口将 AI Agent 与外部工具、数据源和企业系统连接起来。在 DeerFlow 中，MCP 工具与内置工具、沙箱工具和社区工具并列装配到 Agent 的工具列表中：

```
用户请求
    │
    ▼
Middleware Chain
    │
    ▼
Agent Core ──→ Model (LLM)
    │              │
    │              ├─→ 内置 Tools（present_files / ask_clarification / ...）
    │              ├─→ Sandbox Tools（bash / read_file / write_file / ...）
    │              ├─→ Community Tools（web_search / web_fetch / ...）
    │              └─→ MCP Tools ◄── MultiServerMCPClient + MCPSessionPool
    │
    ▼
返回结果
```

与直接手写 JSON-RPC 传输不同，DeerFlow 上游基于 `langchain-mcp-adapters` 的 `MultiServerMCPClient` 实现协议对接，并在其上叠加了 stdio 持久会话池、OAuth Token 轮换管理、内容签名与选择性缓存协调、SQL 持久后台长任务以及多用户个人 MCP 权限隔离。

## 11.2 MCP Server 配置（`extensions_config.json`）

DeerFlow 在 `backend/packages/harness/deerflow/config/extensions_config.py` 中使用 Pydantic 模型 `ExtensionsConfig` 与 `McpServerConfig` 校验 `extensions_config.json`。其中 `mcp_servers` 是一个**以服务器名称为键的字典**（同时支持标准 MCP 别名 `mcpServers`），而不是列表：

```python
# backend/packages/harness/deerflow/config/extensions_config.py

class ExtensionsConfig(BaseModel):
    """Unified configuration for MCP servers and skills."""

    middlewares: list[str | ConfiguredMiddlewareSpec] = Field(default_factory=list)
    mcp_servers: dict[str, McpServerConfig] = Field(
        default_factory=dict,
        description="Map of MCP server name to configuration",
        alias="mcpServers",
    )
    skills: dict[str, SkillStateConfig] = Field(default_factory=dict)
    model_config = ConfigDict(extra="allow", populate_by_name=True)
```

### 11.2.1 完整配置示例（`stdio` / `sse` / `http`）

在 `stdio` 模式下，`command` 必须是**字符串**（可执行程序名或路径），`args` 是**字符串列表**：

```json
{
  "mcp_servers": {
    "filesystem": {
      "enabled": true,
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      "env": {
        "NODE_ENV": "production"
      },
      "description": "受控本地文件系统访问"
    },
    "github": {
      "enabled": true,
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "$GITHUB_TOKEN"
      },
      "description": "GitHub 仓库、Issue 与 PR 操作"
    },
    "remote-sse": {
      "enabled": false,
      "type": "sse",
      "url": "https://mcp.example.com/sse",
      "headers": {
        "X-API-Key": "$MCP_API_KEY"
      }
    },
    "http-api": {
      "enabled": true,
      "type": "http",
      "url": "https://api.example.com/mcp",
      "headers": {
        "Authorization": "Bearer $API_TOKEN"
      },
      "tool_name_prefix": true,
      "tool_call_timeout": 60,
      "session_init_timeout": 30
    }
  }
}
```

### 11.2.2 `McpServerConfig` 核心字段说明

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `enabled` | `bool` | `true` | 是否启用该 MCP Server |
| `type` | `str` | `"stdio"` | 传输类型：`stdio`、`sse` 或 `http`（大小写不敏感；`streamable_http`、`streamable-http`、`streamablehttp` 会自动归约为 `http`；同时兼容 MCP 规范中的 `transport` 别名） |
| `command` | `str \| None` | `None` | `stdio` 模式的启动命令字符串（例如 `"npx"`、`"python"`） |
| `args` | `list[str]` | `[]` | `stdio` 模式的命令行参数列表 |
| `cwd` | `str \| None` | `None` | `stdio` 子进程工作目录 |
| `env` | `dict[str, str]` | `{}` | 传给 `stdio` 子进程的环境变量映射，支持 `$ENV_VAR` 引用 |
| `url` | `str \| None` | `None` | `sse` / `http` 模式的远程服务地址 |
| `headers` | `dict[str, str]` | `{}` | `sse` / `http` 模式的静态请求头（校验器会拒绝同一请求头的大小写重复拼写，防止凭据覆盖泄露） |
| `oauth` | `McpOAuthConfig \| None` | `None` | 服务级 OAuth 2.0 认证配置（`client_credentials` 或 `refresh_token`） |
| `user_oauth` | `McpUserOAuthConfig \| None` | `None` | 面向部署级 HTTP Server 的浏览器端用户 OAuth（与其他凭据模式互斥） |
| `user_auth` | `McpUserScopedAuthConfig \| None` | `None` | 按 DeerFlow `user_id` 注入用户级 HTTP 请求头或 `stdio` 子进程环境变量 |
| `headers_from_context` | `McpContextHeadersConfig \| None` | `None` | 从单次请求的 `config.context.secrets` 动态映射 HTTP 请求头 |
| `agent_auth` | `bool` | `false` | 要求管理员授予的 Agent 身份（仅支持 HTTP） |
| `tool_name_prefix` | `bool` | `true` | 是否自动为发现的工具添加 `{server_name}_` 前缀，避免跨 Server 重名冲突 |
| `tool_call_timeout` | `float \| None` | `None` | 单次 stdio 工具调用及所有传输上后台持久任务调用的超时时间（秒） |
| `session_init_timeout` | `float \| None` | `DEFAULT_MCP_SESSION_INIT_TIMEOUT` | Server 启动握手、工具发现与会话初始化的超时时间（秒） |
| `routing` / `tools` | `McpRoutingConfig` / `dict` | 默认空 | Server 级与单工具级软路由覆盖 |
| `task_toolsets` | `list[McpTaskToolsetConfig]` | `[]` | 声明由 `McpTaskService` 托管的 `submit_tool` / `status_tool` / `cancel_tool` 工具组（同一 Server 内各角色工具名必须全局唯一） |

## 11.3 `MultiServerMCPClient` 与工具加载

DeerFlow 没有独立的自定义 JSON-RPC 客户端或适配器文件，而是将连接参数构造与工具加载分别放在 `backend/packages/harness/deerflow/mcp/client.py` 和 `backend/packages/harness/deerflow/mcp/tools.py`。

### 11.3.1 连接参数构建（`build_server_params` 与 `build_servers_config`）

`backend/packages/harness/deerflow/mcp/client.py` 负责将 Pydantic `McpServerConfig` 转换为 `langchain-mcp-adapters` 的 `MultiServerMCPClient` 所需的字典参数：

```python
# backend/packages/harness/deerflow/mcp/client.py

def build_server_params(server_name: str, config: McpServerConfig) -> dict[str, Any]:
    """Build server parameters for MultiServerMCPClient."""
    transport_type = config.type or "stdio"
    params: dict[str, Any] = {"transport": transport_type}

    if transport_type == "stdio":
        if not config.command:
            raise ValueError(f"MCP server '{server_name}' with stdio transport requires 'command' field")
        params["command"] = config.command
        params["args"] = config.args
        if config.cwd:
            params["cwd"] = config.cwd
        if config.env:
            params["env"] = config.env
    elif transport_type in ("sse", "http"):
        if not config.url:
            raise ValueError(f"MCP server '{server_name}' with {transport_type} transport requires 'url' field")
        params["url"] = config.url
        if (config.model_extra or {}).get("personal_public_network") is True:
            from deerflow.mcp.personal_network import personal_httpx_client_factory

            params["httpx_client_factory"] = personal_httpx_client_factory
        if config.headers:
            for header_name, header_value in config.headers.items():
                reason = illegal_header_value_reason(header_value)
                if reason is not None:
                    raise ValueError(
                        f"MCP server '{server_name}' has a header '{header_name}' "
                        f"that cannot be sent as an HTTP header value: it {reason}"
                    )
            params["headers"] = config.headers
    else:
        raise ValueError(f"MCP server '{server_name}' has unsupported transport type: {transport_type}")

    return params


def build_servers_config(extensions_config: ExtensionsConfig) -> dict[str, dict[str, Any]]:
    """Build servers configuration for MultiServerMCPClient."""
    enabled_servers = extensions_config.get_discoverable_mcp_servers()
    if not enabled_servers:
        return {}

    servers_config = {}
    for server_name, server_config in enabled_servers.items():
        try:
            servers_config[server_name] = build_server_params(server_name, server_config)
        except Exception as e:
            logger.error(f"Failed to configure MCP server '{server_name}': {e}")
    return servers_config
```

其中有两个值得关注的安全细节：

1. **HTTP 头值合法性预检（`illegal_header_value_reason`）**：如果静态 Header（常见为 API Key）包含换行符或非法首尾空白，底层 `h11` 会在异常消息中把完整 Header 值回显给模型。`build_server_params()` 提前在配置构造阶段拦截并丢弃该 Server，防止凭据泄露到对话上下文。
2. **个人公网网络隔离（`personal_httpx_client_factory`）**：对于普通用户保存的个人远端 MCP 连接（带有 `personal_public_network: true` 标记），自动注入公网校验 `httpx_client_factory`，阻止 SSRF 访问内网地址。

### 11.3.2 工具发现、会话池与路径重写（`mcp/tools.py`）

`backend/packages/harness/deerflow/mcp/tools.py` 依托 `MultiServerMCPClient` 完成工具发现，并叠加了多项运行时增强：

- **工具名安全校验（`_VALID_MCP_TOOL_NAME`）**：外部 MCP Server 返回的工具名会被正则 `^[A-Za-z0-9_-]+$` 规范校验，避免延迟加载（deferred）的工具名注入换行符或 Markdown 破坏系统提示词结构。
- **工具名前缀（`tool_name_prefix`）**：默认开启，按 `{server_name}_{original_tool_name}` 命名（如 `filesystem_read_file`、`github_search_repositories`），避免多 Server 工具重名。
- **持久 stdio 会话池（`MCPSessionPool`）**：在 `deerflow/mcp/session_pool.py` 中复用 stdio 子进程会话，并通过 `stdio_binding_fingerprint()` 生成不含明文密钥的启动指纹，在配置变更时精准淘汰旧绑定（`StaleMCPBindingError`）。
- **本地文件路径重写（`_local_uri_to_virtual_path`）**：stdio MCP Server（如 Playwright 截图工具）在当前线程的用户数据目录下生成文件后，返回文本中的本地绝对路径或 `file://` URI 会自动重写为 `/mnt/user-data/...` 虚拟路径，使沙箱和产物 API 可以无缝访问，且绝不暴露线程目录之外的宿主机文件。
- **同步调用包装（`make_sync_tool_wrapper`）**：在 `deerflow/tools/sync.py` 中统一封装同步调用入口，避免在已运行的事件循环中嵌套 `asyncio.run` 导致死锁。

## 11.4 OAuth 认证支持

对于需要 OAuth 2.0 认证的 `http` / `sse` MCP Server，DeerFlow 在 `backend/packages/harness/deerflow/mcp/oauth.py` 提供了 `OAuthTokenManager`。

### 11.4.1 `client_credentials` 与 `refresh_token` 配置示例

```json
{
  "mcp_servers": {
    "enterprise-api": {
      "enabled": true,
      "type": "http",
      "url": "https://api.company.com/mcp",
      "oauth": {
        "enabled": true,
        "grant_type": "client_credentials",
        "client_id": "$OAUTH_CLIENT_ID",
        "client_secret": "$OAUTH_CLIENT_SECRET",
        "token_url": "https://auth.company.com/oauth/token",
        "scope": "read write"
      }
    },
    "user-service": {
      "enabled": true,
      "type": "sse",
      "url": "https://user-service.example.com/sse",
      "oauth": {
        "enabled": true,
        "grant_type": "refresh_token",
        "client_id": "$CLIENT_ID",
        "client_secret": "$CLIENT_SECRET",
        "refresh_token": "$REFRESH_TOKEN",
        "token_url": "https://oauth.example.com/token",
        "refresh_skew_seconds": 300
      }
    }
  }
}
```

### 11.4.2 跨事件循环并发锁与 Token 轮换持久化

上游 `OAuthTokenManager` 针对生产多进程与同步工具调用场景做了两项关键设计：

1. **使用 `threading.Lock` 而非 `asyncio.Lock`**：嵌入式或同步工具包装器会在线程池中为每次调用启动独立的 `asyncio.run()` 事件循环。`asyncio.Lock` 会绑定到首个竞争它的事件循环，跨循环访问会触发 `bound to a different event loop` 错误；`_OAuthState` 使用标准 `threading.Lock` 保障跨线程、跨事件循环刷新安全。
2. **共享 Token 轮换存储（`McpOAuthTokenStore`）**：在 `refresh_token` 模式下，许多 OAuth 提供商启用单次使用轮换令牌（Rotating Refresh Token）。`OAuthTokenManager` 通过 `oauth_store` 加密持久化轮换后的令牌链；当上游返回 `invalid_grant` 时，抛出 `McpOAuthReauthorizationRequired`，向用户清晰提示需要重新授权（并在密钥不匹配时提示统一各实例的 `DEER_FLOW_CREDENTIALS_KEY`）。

## 11.5 工具缓存、`ConfigSignature`、`SharedResetMarker` 与选择性协调

早期的 MCP 缓存仅依赖配置文件的 `mtime`（修改时间）判断是否失效，但在生产环境中存在明显漏洞：同一秒内连续写入、容器卷/网络文件系统时间戳精度丢失、以及 `git checkout` / `cp -p` 保留旧时间戳时，纯 `mtime >` 比较会漏检变更。

上游 `backend/packages/harness/deerflow/mcp/cache.py` 彻底重构了缓存机制，引入了**内容签名 + 跨进程共享重置标记 + 选择性协调**三位一体架构。

### 11.5.1 三元组内容签名（`ConfigSignature`）

在 `backend/packages/harness/deerflow/config/file_signature.py` 中定义了统一的配置文件签名类型：

```python
# backend/packages/harness/deerflow/config/file_signature.py

# (mtime, size, sha256-hexdigest)
ConfigSignature = tuple[float | None, int | None, str | None]


def read_config_with_signature(config_path: Path) -> tuple[bytes, ConfigSignature]:
    """Read config_path once and return its bytes with the signature of those bytes."""
    stat_result = config_path.stat()
    data = config_path.read_bytes()
    return data, (stat_result.st_mtime, len(data), hashlib.sha256(data).hexdigest())
```

- **全量 SHA-256 哈希**：即使同一秒内替换了字节长度完全相同的新内容，`sha256` 也会立即变化。
- **单次读取绑定签名（`read_config_with_signature`）**：解析的字节与记录的签名来自同一次文件读取，杜绝“先解析旧内容、后探测新签名”导致缓存永久错配的竞态条件。
- **同时追踪路径与签名（`_config_path` + `_config_signature`）**：切换到另一份 mtime 更旧的配置文件时也能被立即识别。

### 11.5.2 跨进程缓存重置广播（`SharedResetMarker`）

即使 `extensions_config.json` 一个字节都没变，远程 MCP Server 也可能动态增删了 `tools/list` 中的工具。当管理员通过 `POST /api/mcp/cache/reset` 触发刷新时，如何通知共享同一配置目录的其他 Gateway Worker 或 Pod？

`backend/packages/harness/deerflow/config/shared_reset_marker.py` 实现了 `SharedResetMarker` 与 `SharedResetMarkerTracker`，并在 `mcp/cache.py` 中实例化为：

```python
# backend/packages/harness/deerflow/mcp/cache.py

MCP_CACHE_RESET_MARKER = SharedResetMarker("mcp-cache-reset")
```

工作流程如下：

1. **原子写入隐藏标记文件**：调用 `publish_mcp_tools_cache_reset()` 时，在 `extensions_config_write_lock` 与跨进程文件锁 `extensions_config_file_lock` 保护下，向 `extensions_config.json` 同目录原子写入 `.extensions_config.json.mcp-cache-reset.json`，包含随机生成的 `generation`、`previous_generation` 与 `published_at`。
2. **先发布后清理（Publish-before-retire）**：先写入共享标记文件，再调用 `reset_mcp_tools_cache()` 清理本进程缓存并关闭持久会话池。如果发布失败则向上抛错，确保不会出现“只有当前 Worker 刷新了”的不一致状态。
3. **跨 Worker 感知**：其他 Worker 在每次查询缓存前通过 `MCP_CACHE_RESET_MARKER.current_signature(config_path)` 对比上次记录的 `_cache_reset_marker_signature`，一旦变化即在下次查询时淘汰旧会话并重新发现工具。

### 11.5.3 选择性协调（Selective MCP Reconciliation）

`extensions_config.json` 同时包含 `skills`、`middlewares` 和 `mcp_servers`。如果只是切换了一个 Skill 的开关，或者只修改了某一个 MCP Server 的参数，全量销毁并重启所有 MCP Server 会造成不必要的开销与连接抖动。

`backend/packages/harness/deerflow/mcp/cache.py` 引入了**选择性协调机制**：

- **`_effective_mcp_config_snapshot()`**：仅提取 MCP 相关切片（按声明顺序排列的已启用 Server 与归一化后的 `mcpInterceptors`）。如果仅改动了 `skills` 字段，不会触发 MCP 重载。
- **`_AppliedMcpRevision` 与 `_server_tool_cache`**：缓存按 Server 名称独立保存每个 Server 的发现结果（`_ServerToolCacheEntry(snapshot, interceptors, result)`），并记录进程内已生效的修订基线 `_applied_mcp_revision`（含 `stdio_connections` 指纹映射与 `server_snapshots`）。
- **`_RECONCILE_SELECTIVE` vs `_RECONCILE_FULL`**：
  - 当仅增删或修改了部分 Server 且全局 `mcpInterceptors` 未变化时，规划为 `_RECONCILE_SELECTIVE`：仅淘汰变更/移除的 Server 缓存与对应 stdio 绑定，**未变更 Server 的 `BaseTool` 实例与持久会话保持原样复用**。
  - 当全局 `mcpInterceptors` 变化、收到 `SharedResetMarker` 重置或发生异常回退时，规划为 `_RECONCILE_FULL`：在临界区外通过 `retired_pool.close_all_sync()` 安全关闭旧会话池并重建。
- **`refresh_mcp_cache_if_active()`**：即使当前所有 MCP Server 都被禁用，工具装配阶段也会调用该函数做轻量失效检查，确保禁用最后一个 Server 时旧会话池能够被及时回收。

## 11.6 SQL 持久化的后台 MCP 长任务（`McpTaskService`）

对于执行时间长达数分钟甚至数小时的外部 MCP 任务（例如视频渲染、大规模数据分析、异步构建流水线），如果阻塞在同步/异步工具调用中等待，极易触发 LLM 或 HTTP 超时，且进程重启后任务状态会彻底丢失。

DeerFlow 在 `backend/app/mcp_tasks/service.py` 中实现了基于 SQL 数据库持久化的 **`McpTaskService`**，将长耗时 MCP 任务彻底移出 Agent 执行循环。

### 11.6.1 `task_toolsets` 声明方式

在 `extensions_config.json` 中，可以为任意支持异步提交/查询/取消模式的 MCP Server 声明 `task_toolsets`：

```json
{
  "mcp_servers": {
    "render-farm": {
      "enabled": true,
      "type": "http",
      "url": "https://render.example.com/mcp",
      "tool_call_timeout": 30,
      "task_toolsets": [
        {
          "name": "video-render",
          "submit_tool": "submit_render_job",
          "status_tool": "get_render_status",
          "cancel_tool": "cancel_render_job"
        }
      ]
    }
  }
}
```

`McpServerConfig._validate_task_tool_bindings()` 会确保同一个 Server 内不同 toolset 与不同角色（`submit_tool`、`status_tool`、`cancel_tool`）绑定的工具名互不冲突。

### 11.6.2 `McpTaskService` 核心架构与容错机制

```python
# backend/app/mcp_tasks/service.py

class McpTaskService:
    """Persist and poll long-running MCP tasks outside the Agent loop."""

    def __init__(
        self,
        *,
        repository,
        drivers: McpTaskDriverRegistry,
        poll_interval_seconds: int,
        lease_seconds: int,
        max_concurrent_polls: int,
        max_poll_backoff_seconds: int = 300,
        input_required_poll_interval_seconds: int = 60,
        tracking_degraded_after_errors: int = 3,
        max_result_bytes: int = 65_536,
        result_preview_max_chars: int = 2_000,
        launch_notification: Callable[..., Awaitable[dict[str, Any]]] | None = None,
        get_run: Callable[..., Awaitable[Any | None]] | None = None,
    ) -> None:
        ...
```

其生产级设计要点如下：

1. **数据库持久化与租约认领（Lease Ownership）**：每个实例拥有唯一 `_lease_owner`（`hostname:uuid`），按 `lease_seconds` 租约批量认领待轮询任务；如果在控制操作期间失去租约（`_control_lease_lost` 事件置位），`_require_control_lease()` 会立即取消当前协程，避免多实例脑裂重复处理。
2. **受控并发与指数退避**：通过 `max_concurrent_polls` 限制并发轮询数；遇到临时连接故障（`McpTaskConnectionUnavailableError`）时按指数退避（上限 `max_poll_backoff_seconds`，默认 300 秒），连续失败达到 `tracking_degraded_after_errors`（默认 3 次）后标记追踪降级；当远程任务处于 `input_required` 状态时自动降频至 `input_required_poll_interval_seconds`（默认 60 秒）。
3. **结果有界存储与产物预览**：错误文本截断至 `_MAX_PERSISTED_ERROR_CHARS`（4,000 字符），任务结果受 `max_result_bytes`（64 KB）与 `result_preview_max_chars`（2,000 字符）约束，超长结果写入产物文件避免撑爆数据库行或上下文窗口。
4. **异步回调通知与优雅排空**：任务进入终态后，通过 `launch_notification` 触发对应 Thread/Run 的续跑通知（最多重试 `_MAX_NOTIFICATION_ATTEMPTS = 5` 次）；服务停止时通过 `_compensation_tasks` 与 `_CANCELLATION_DRAIN_TIMEOUT_SECONDS`（5 秒）安全释放租约，保证未完成任务可被其他健康实例立刻接管。

## 11.7 多用户个人 MCP 访问控制（`personal_mcp_authority`）

在多用户部署中，普通用户可以在自己的命名空间下添加个人 MCP Server，而管理员可能拥有配置内网或特权 MCP 连接的能力。如果某用户曾经以管理员身份保存过一条特权个人 MCP 连接，随后其管理员角色被撤销，系统必须在**发现阶段**与**每次调用阶段**实时阻断该连接，绝不能复用历史权限缓存。

这一机制由 `backend/packages/harness/deerflow/mcp/personal_access.py`（Harness 抽象策略层）与 `backend/app/gateway/personal_mcp_access.py`（Gateway 实时账户绑定层）共同实现。

### 11.7.1 策略判定与 Fail-Closed 拦截

```python
# backend/packages/harness/deerflow/mcp/personal_access.py

def requires_admin(server: McpServerConfig) -> bool:
    # 仅在普通用户策略下显式批准的连接才带有 personal_public_network: true；
    # 缺失标记（含遗留个人配置）同样视为需要管理员权限。
    return (server.model_extra or {}).get("personal_public_network") is not True


async def authorized_personal_config(owner: str, config: ExtensionsConfig) -> ExtensionsConfig:
    """在工具发现启动或连接之前过滤掉无权访问的特权连接。"""
    if not any(server.enabled and requires_admin(server) for server in config.mcp_servers.values()) or await _is_current_admin(owner):
        return config
    return config.model_copy(
        update={
            "mcp_servers": {
                name: server
                for name, server in config.mcp_servers.items()
                if not requires_admin(server)
            }
        }
    )


async def require_personal_mcp_access(owner: str, server: McpServerConfig) -> None:
    if requires_admin(server) and not await _is_current_admin(owner):
        raise ToolException(
            "Current administrator access is required for this personal MCP connection; "
            "save it again under your current permissions"
        )
```

如果未注册 `_admin_checker` 或查询账户数据库时发生异常，`_is_current_admin()` 一律 **fail-closed 返回 `False`**，绝不沿用先前的管理员状态。

### 11.7.2 Gateway 实时管理员核验（`personal_mcp_authority`）

Gateway 在生命周期启动时通过 `personal_mcp_authority()` 异步上下文管理器将实时账户查询注入 Harness：

```python
# backend/app/gateway/personal_mcp_access.py

async def _is_current_admin(owner: str) -> bool:
    if is_auth_disabled() and owner == AUTH_DISABLED_USER_ID:
        return True
    user = await get_local_provider().get_user(owner)
    return user is not None and user.system_role == "admin"


@asynccontextmanager
async def personal_mcp_authority():
    loop = asyncio.get_running_loop()

    async def check(owner: str) -> bool:
        if asyncio.get_running_loop() is loop:
            return await _is_current_admin(owner)
        # 同步工具发现运行在独立事件循环的装配工作线程中；
        # 必须将协程投递回 Gateway 主事件循环，避免跨循环复用共享数据库连接池。
        return await asyncio.wrap_future(
            asyncio.run_coroutine_threadsafe(_is_current_admin(owner), loop)
        )

    previous = set_personal_mcp_admin_checker(check)
    try:
        yield
    finally:
        set_personal_mcp_admin_checker(previous)
```

这段实现优雅地解决了两个关键问题：
1. **实时权威性**：每次校验都直接通过 `get_local_provider().get_user(owner)` 读取最新 `system_role == "admin"`，角色降权即时生效。
2. **跨线程事件循环安全**：当工具发现跑在后台装配线程的独立事件循环时，自动通过 `asyncio.run_coroutine_threadsafe(..., loop)` 调度回 Gateway 持有数据库连接池的主循环执行查询。

## 11.8 常见 MCP Server 配置与自定义 Server 骨架

### 11.8.1 常见企业 MCP Server 配置（字典键控格式）

```json
{
  "mcp_servers": {
    "filesystem": {
      "enabled": true,
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/mnt/shared-docs"],
      "description": "只读/受控目录文件访问"
    },
    "github": {
      "enabled": true,
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "$GITHUB_TOKEN"
      },
      "description": "GitHub 代码检索与 PR 管理"
    },
    "postgres": {
      "enabled": true,
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost/mydb"],
      "description": "PostgreSQL 只读数据查询"
    }
  }
}
```

### 11.8.2 自定义 Python MCP Server 最小骨架

使用官方 `mcp` Python SDK 即可快速编写可接入 DeerFlow 的自定义 MCP Server：

```python
from mcp.server import Server
from mcp.types import TextContent, Tool

server = Server("enterprise-db")


@server.list_tools()
async def list_tools() -> list[Tool]:
    return [
        Tool(
            name="query_readonly",
            description="执行只读 SQL 查询",
            inputSchema={
                "type": "object",
                "properties": {
                    "sql": {"type": "string", "description": "SELECT 查询语句"}
                },
                "required": ["sql"],
            },
        )
    ]


@server.call_tool()
async def call_tool(name: str, arguments: dict) -> list[TextContent]:
    if name == "query_readonly":
        # 在此处执行租户校验、只读限制与审计日志记录
        return [TextContent(type="text", text="[]")]
    raise ValueError(f"Unknown tool: {name}")
```

将其以 `stdio` 方式注册到 `extensions_config.json`（`command` 为 `"python"`，`args` 为 `["-m", "my_company.mcp_db_server"]`）即可被 `MultiServerMCPClient` 自动发现并生成 `enterprise-db_query_readonly` 工具。

### 11.8.3 错误处理策略总结

| 场景 | DeerFlow 源码处理策略 |
|------|-----------------------|
| 单台 MCP Server 配置非法（如缺少 `command`/`url` 或 Header 含非法字符） | `build_servers_config()` 记录错误并跳过该 Server，不影响其余 Server 加载 |
| 配置文件临时不可读或丢失 | `mcp/cache.py` 保留最近一次有效工具快照（fail-soft），避免热路径崩溃 |
| OAuth `refresh_token` 被撤销（`invalid_grant`） | 抛出 `McpOAuthReauthorizationRequired`，提示重新授权而不泄露令牌内容 |
| 后台长任务轮询临时超时或断连 | `McpTaskService` 指数退避重试，达到退化阈值后标记降级状态 |
| 非管理员尝试访问特权个人 MCP | `authorized_personal_config()` 发现前过滤，`require_personal_mcp_access()` 调用前 fail-closed 抛出 `ToolException` |

## 本章小结

本章对照上游 `bytedance/deer-flow` 源码，系统剖析了 MCP 集成的完整工程体系：

1. **字典键控配置**：`extensions_config.json` 通过 `ExtensionsConfig` 与 `McpServerConfig` 校验字典键控的 `mcp_servers`，`stdio` 传输使用字符串 `command` 与列表 `args`，并支持 `sse` / `http`（含 `transport` 与 `streamable_http` 别名）及多种凭据注入模式。
2. **`MultiServerMCPClient` 与工具装配**：`mcp/client.py` 的 `build_server_params()` / `build_servers_config()` 构造连接参数，`mcp/tools.py` 叠加工具名正则校验、`tool_name_prefix`、`MCPSessionPool` 持久会话池及 `/mnt/user-data/...` 虚拟路径重写。
3. **内容签名与选择性协调**：`mcp/cache.py` 用三元组 `ConfigSignature` `(mtime, size, sha256)` 替代纯 `mtime`，配合 `SharedResetMarker` 实现跨 Worker 广播刷新，并通过 `_AppliedMcpRevision` 与 `_server_tool_cache` 实现按 Server 粒度的选择性协调。
4. **SQL 持久后台任务与个人权限隔离**：`McpTaskService`（`backend/app/mcp_tasks/service.py`）以租约与退避机制托管长耗时任务；`personal_mcp_authority`（`backend/app/gateway/personal_mcp_access.py`）以实时管理员核验保障多用户个人 MCP 安全隔离。

> **💡 最佳实践**：在多 MCP Server 部署中保持 `tool_name_prefix: true` 并为所有远端 Server 配置合理的 `session_init_timeout` 与 `tool_call_timeout`，防止单台外部服务挂起拖慢整个 Agent 装配流程。

---

**下一步**：阅读第十二章，学习自定义 Markdown Skill 的编写规范、安装校验、安全扫描与演化工作流。
