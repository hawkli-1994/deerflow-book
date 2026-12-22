# 第十四章 · DeerFlow 企业级应用案例

> **本章目标**：
> 1. 建立清晰的企业级能力矩阵，准确区分 DeerFlow `2.3.0-dev` **原生内置（Built-in）**安全与持久化底座与**自定义二次开发（Custom Extension）**扩展点
> 2. 深入理解统一单进程 Gateway 架构（Port 8001）、原生认证体系（本地登录限流/JWT Cookie/OIDC SSO/Scoped PAT）、可插拔授权（`AuthorizationProvider` 与两层 `RbacAuthorizationProvider`）、统一 SQL 持久化与 DeerMem 分片 Markdown 记忆
> 3. 掌握面向企业场景的规范扩展方式：自定义 OPA/企业目录 `AuthorizationProvider`、外部企业知识库（RAG）、飞书审批卡片与多模态品牌合规扩展，以及统一 Gateway 的 Kubernetes 生产部署

---

## 14.1 企业级能力矩阵：Built-in 原生底座 vs. Custom Extension 扩展点

在规划企业级 DeerFlow 平台时，最常见的架构误区是把上游已经原生提供的认证、RBAC、持久化和审批能力重新造一遍。下表将典型企业需求映射到 `bytedance/deer-flow`（`main` / `2.3.0-dev`）的真实原生子系统或推荐扩展点：

| 企业级能力 | 归属 | 对应上游模块 / 扩展点 | 说明 |
|------------|------|-----------------------|------|
| **统一服务架构** | **Built-in 原生** | 单进程 FastAPI Gateway（Port `8001`）内嵌 LangGraph 运行时 | 不再需要独立 Port `2024` 的 LangGraph Server |
| **本地登录与暴力破解防护** | **Built-in 原生** | `backend/app/gateway/auth/local_provider.py`、`login_throttle.py` | 邮箱密码登录 + 基于共享数据库的跨副本 IP 登录限流 |
| **浏览器会话与令牌失效** | **Built-in 原生** | `backend/app/gateway/auth/jwt.py`、`session_cookie.py` | HS256 JWT Cookie、`token_version`（`ver`）即时吊销、`SessionCookiePolicy` |
| **企业单点登录（OIDC SSO）** | **Built-in 原生** | `backend/app/gateway/auth/oidc.py`、`deerflow/config/auth_config.py` | 厂商无关 OIDC Discovery、PKCE S256、JWKS 缓存与 `PyJWK` 验签、邮箱域名/管理员自动配置 |
| **自动化 / CI 访问令牌** | **Built-in 原生** | `backend/app/gateway/auth/pat.py` | `dfp_` 前缀 32 字节 CSPRNG PAT、仅存 SHA-256 摘要、路由默认拒绝（default-deny） |
| **资源级 RBAC 与两层防御** | **Built-in 原生** | `backend/packages/harness/deerflow/authz/provider.py`、`rbac.py`、`adapter.py` | `AuthorizationProvider` 协议 + `RbacAuthorizationProvider`（装配期过滤 + 运行期 `GuardrailAuthorizationAdapter`） |
| **工具级人工审批（HITL）** | **Built-in 原生** | `backend/packages/harness/deerflow/approvals/`、`app/gateway/tool_approvals.py` | `ask`/`auto`/`full` 模式、SQL CAS 持久化与 `/api/threads/{thread_id}/tool-approvals*`（详见第十三章） |
| **统一 SQL 持久化** | **Built-in 原生** | `backend/packages/harness/deerflow/persistence/` | SQLite（WAL 单文件）与 PostgreSQL 统一存储，29 个业务域子包、71 个 Alembic 迁移 |
| **用户与 Agent 长期记忆** | **Built-in 原生** | `backend/packages/harness/deerflow/agents/memory/backends/deermem/` | DeerMem 分片 Markdown 事实存储 + `memory.json` 共享摘要与双版本号事务 |
| **OPA / 企业租户目录策略引擎** | **Custom Extension** | 实现 `deerflow.authz.provider.AuthorizationProvider` 并配置 `authorization.provider.use` | 将企业外部策略中心或组织架构属性接入 DeerFlow 两层授权管线 |
| **外部企业知识库（RAG）** | **Custom Extension** | 自定义 MCP Server 或 LangChain Tool（独立于内置 DeerMem） | 对接 Milvus / Elasticsearch / Confluence / 飞书文档并按 `Principal` 权限过滤 |
| **飞书审批卡片与品牌合规发布** | **Custom Extension** | 对接 `/api/threads/{thread_id}/tool-approvals*` 与自定义 Skill/后处理钩子 | 企业 IM 通知桥接与 PPT/视频品牌规范后处理 |
| **Kubernetes 高可用部署** | **Custom Extension** | K8s `Deployment` / `HPA` / `Service`（围绕单进程 Gateway `8001`） | 结合 PostgreSQL、Redis StreamBridge 与 Sandbox Provisioner 弹性伸缩 |

---

# 第一部分：DeerFlow 原生企业级底座（Built-in Enterprise Foundations）

本部分所有路径、类名、配置项与迁移数量均基于上游 `bytedance/deer-flow`（`main` / `2.3.0-dev`）源码核验。

## 14.2 统一单进程 Gateway 架构（Port 8001）

在早期双服务形态中，Gateway（`8001`）需要通过 HTTP 代理将对话请求转发给独立的 LangGraph Server（`2024`）。在 DeerFlow `2.3.0-dev` 中，运行时已重构为**统一单进程 Gateway 架构（Port `8001`）**：FastAPI Gateway 进程内直接托管 LangGraph 编译图、中间件链、流式事件桥接与审批运行时，大幅降低了认证透传复杂度与跨进程序列化开销。

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│                DeerFlow 2.3.0-dev Unified Gateway Architecture               │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌────────────────────────────────────────────────────────────────────────┐  │
│  │                    Frontend (Next.js)                                  │  │
│  │        Agent Chat  │  Projects  │  Tool Approvals  │  Admin UI         │  │
│  └───────────────────────────────────┬────────────────────────────────────┘  │
│                                      │                                       │
│                                      ▼                                       │
│  ┌────────────────────────────────────────────────────────────────────────┐  │
│  │                Nginx / Kubernetes Ingress (Port 2026)                  │  │
│  │                     TLS 终止 · 反向代理 · 边缘限流                        │  │
│  └───────────────────────────────────┬────────────────────────────────────┘  │
│                                      │                                       │
│                                      ▼                                       │
│  ┌────────────────────────────────────────────────────────────────────────┐  │
│  │              Unified Gateway Process (FastAPI, Port 8001)              │  │
│  │                                                                        │  │
│  │  ┌──────────────────────┐   ┌───────────────────────────────────────┐  │  │
│  │  │  app/gateway/auth/   │   │  Embedded LangGraph Runtime           │  │  │
│  │  │  - Local + Throttle  │   │  - Layer 1 Authz (filter_resources)   │  │  │
│  │  │  - JWT Cookie        │──►│  - Layer 2 GuardrailAuthorization     │  │  │
│  │  │  - OIDC SSO (JWKS)   │   │  - ToolApprovalMiddleware (HITL)      │  │  │
│  │  │  - Scoped dfp_ PATs  │   │  - Subagents & MCP Tools              │  │  │
│  │  └──────────────────────┘   └───────────────────────────────────────┘  │  │
│  └────────────┬──────────────────────┬───────────────────────┬────────────┘  │
│               │                      │                       │               │
│               ▼                      ▼                       ▼               │
│  ┌────────────────────┐   ┌────────────────────┐   ┌────────────────────┐    │
│  │ Unified SQL Store  │   │ DeerMem Storage    │   │ Sandbox Provisioner│    │
│  │ SQLite / PostgreSQL│   │ Sharded Markdown   │   │ & Redis Stream     │    │
│  │ (71 Migrations)    │   │ + memory.json      │   │ Bridge (Multi-Pod) │    │
│  └────────────────────┘   └────────────────────┘   └────────────────────┘    │
│                                                                              │
└──────────────────────────────────────────────────────────────────────────────┘
```

多副本水平扩展时，只需将 `database.backend` 设为 `postgres`、启用共享 `login_throttle` 表与 Redis `StreamBridge` / `checkpoint_cache`，多个无状态 Gateway Pod（`8001`）即可直接共享用户会话、锁租约、流式事件与工具审批状态。

## 14.3 原生身份认证体系（`backend/app/gateway/auth/`）

> 源码位置：`backend/app/gateway/auth/`（17 个 Python 模块 + `repositories/`）与 `backend/packages/harness/deerflow/config/auth_config.py`

DeerFlow 内置了完整的身份认证层，涵盖四种企业高频认证能力：

### 14.3.1 本地密码登录与数据库级登录限流

- `local_provider.py` 与 `password.py` 提供本地邮箱密码注册与登录（可通过 `auth.local.allow_registration: false` 关闭自助注册，仅允许 SSO 开通账号）。
- `login_throttle.py` 中的 `resolve_login_throttle_store()` 根据 `auth.local.throttle_storage`（`auto` / `db` / `memory`）与 `database.backend` 选择限流后端：
  - 当配置了 `sqlite` 或 `postgres` 时，`auto` 自动解析为 `SqlLoginThrottleStore`，通过共享 `login_throttle` 表在所有 Gateway 副本间统一执行每 IP 失败次数封禁（`max_login_attempts`，默认 `5`，最小为 `2`）。
  - 若显式配置 `throttle_storage: db` 但数据库引擎未就绪，进程启动期会直接 `SystemExit` 拒绝带病启动，防止多副本退化为各自独立的内存计数器。

### 14.3.2 JWT 会话 Cookie 与即时失效

- `jwt.py` 定义 `TokenPayload(sub, exp, iat, ver)` 与 `create_access_token()` / `decode_token()`（HS256）。其中 `ver` 字段对应数据库中的 `User.token_version`：当管理员重置密码、禁用账号或强制下线时递增 `token_version`，所有旧 JWT 立即失效。
- `session_cookie.py` 通过 `resolve_session_cookie_policy()` 统一管理 `access_token` Cookie 的 `Secure` 标志与持久期，避免非 HTTPS 公网环境下意外签发持久化不安全 Cookie。

### 14.3.3 厂商无关 OIDC SSO（Discovery + PKCE + JWKS）

`oidc.py` 中的 `OIDCService` 实现了标准 OpenID Connect 认证流程，可直接对接 Keycloak、Okta、Azure AD（Entra ID）、Google Workspace 或企业自建 IdP：

```python
# 来源：bytedance/deer-flow/backend/app/gateway/auth/oidc.py（核心结构节选）
OIDC_DISCOVERY_PATH = "/.well-known/openid-configuration"
METADATA_CACHE_TTL = 300  # 5 minutes
JWKS_CACHE_TTL = 300


@dataclass(frozen=True)
class OIDCMetadata:
    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    userinfo_endpoint: str | None
    jwks_uri: str


@dataclass(frozen=True)
class OIDCIdentity:
    provider: str
    subject: str
    email: str
    email_verified: bool
    name: str | None
    claims: dict[str, Any]
```

关键安全特性包括：
- 按 `issuer` 缓存 `/.well-known/openid-configuration` 元数据与 JWKS（默认 TTL 300 秒），遇到 `kid` 未命中时支持 `force_refresh=True` 刷新公钥集，使用 `jwt.PyJWK` 验签。
- 默认开启 PKCE S256（`pkce_enabled: true`）与 `nonce` 校验（`nonce_enabled: true`）。
- 支持企业账号准入策略（`OIDCProviderConfig`）：`auto_create_users`、`require_verified_email`、`allowed_email_domains` 与 `admin_emails` 首次登录自动授管理员角色。

### 14.3.4 作用域受限的 Personal Access Token（`dfp_` PAT）

`pat.py` 为 CI/CD、定时脚本和外部系统集成提供编程式凭证，遵循**最小权限 + 默认拒绝（Default-Deny）**原则：

- **格式与存储**：令牌格式为 `dfp_` + base62(32 字节 CSPRNG 随机数)，仅在创建响应中展示一次，数据库仅保存 **SHA-256 摘要**；校验时按摘要索引查询并做常量时间比对，失败统一返回泛化 401。
- **权限收窄**：`PAT_ALLOWED_SCOPES` 包含 `threads:*`、`runs:*`、`projects:*`、`agents:read|write`、`schedules:read|write`、`subagents:read|write`，PAT 只能收窄其所属用户的权限，绝不能放大权限。
- **默认拒绝路由表（`_PAT_ROUTE_RULES`）**：即使用户拥有全量权限，PAT 也只能访问 `_PAT_ROUTE_RULES` 显式放行的路径与方法。诸如 `/api/memory/*`、凭据切换以及**工具审批提交端点（`tool-approvals`）**均对 PAT 默认拒绝。

## 14.4 可插拔资源授权与内置 RBAC（`backend/packages/harness/deerflow/authz/`）

> 源码位置：
> - `backend/packages/harness/deerflow/config/authorization_config.py`
> - `backend/packages/harness/deerflow/authz/provider.py`
> - `backend/packages/harness/deerflow/authz/rbac.py`
> - `backend/packages/harness/deerflow/authz/adapter.py`

DeerFlow 并没有把 RBAC 硬编码在路由装饰器中，而是抽象出与 `GuardrailProvider` 平行的可插拔协议 `AuthorizationProvider`，通过**同一份策略实现两层纵深防御（Two-Layer Defense-in-Depth）**：

1. **Layer 1 · 装配期可见性过滤（`filter_resources()`）**：在将工具、模型或 Skill 绑定给 Agent 之前，直接剔除当前 `Principal` 无权访问的候选项，使模型根本看不到禁用工具，`tool_search` 也无法将其召回（Fail-Closed）。
2. **Layer 2 · 运行期执行拦截（`GuardrailAuthorizationAdapter`）**：将 `AuthorizationProvider` 适配为 `GuardrailProvider` 协议，复用 `GuardrailMiddleware` 在工具调用执行前做动态参数与身份复核（每次请求通过 `build_principal_from_context()` 重新构造 `Principal`，不缓存过期身份）。

```python
# 来源：bytedance/deer-flow/backend/packages/harness/deerflow/authz/provider.py
@dataclass
class Principal:
    user_id: str | None = None
    role: str | None = None
    oauth_provider: str | None = None
    oauth_id: str | None = None
    channel_user_id: str | None = None
    is_internal: bool = False
    attributes: dict[str, Any] = field(default_factory=dict)


@dataclass
class AuthzRequest:
    principal: Principal
    resource: str   # "tool" | "model" | "skill" | "sandbox" | "mcp_server" | "route" | ...
    action: str     # "call" | "list" | "use" | "activate" | "execute" | "read" | "write"
    target: str
    context: dict[str, Any] = field(default_factory=dict)


@runtime_checkable
class AuthorizationProvider(Protocol):
    name: str

    def authorize(self, request: AuthzRequest) -> AuthzDecision: ...
    async def aauthorize(self, request: AuthzRequest) -> AuthzDecision: ...
    def filter_resources(
        self,
        principal: Principal,
        resource_type: str,
        candidates: list[str],
    ) -> list[str]: ...
```

内置的 `RbacAuthorizationProvider` 在启动时将 `config.yaml` 中的角色策略预编译为不可变的 `_CompiledPolicy`：
- 支持 8 类资源配置键：`tools`、`models`、`skills`、`sandbox`、`mcp_servers`、`routes`、`plugin_actions`、`plugin_management`。
- **Deny 永远优先于 Allow**（`if target in self.denied: return False`）。
- 未知或缺失角色不会静默放行，而是抛出 `ValueError`，由外层 `AuthorizationConfig.fail_closed`（默认 `true`）统一拒止。

```yaml
# config.yaml — 内置 RbacAuthorizationProvider 配置示例
authorization:
  enabled: true
  fail_closed: true
  default_role: user
  provider:
    use: "deerflow.authz.rbac:RbacAuthorizationProvider"
    config:
      roles:
        admin:
          tools: { allow: "*" }
          models: { allow: "*" }
          sandbox: { allow: "*" }
        user:
          tools: { allow: "*", deny: ["update_agent"] }
          models: { allow: ["gpt-4o", "claude-sonnet"] }
          skills: { allow: "*" }
        guest:
          tools: { allow: ["web_search", "read_file"] }
          sandbox: { allow: false }
```

## 14.5 统一 SQL 持久化层（`backend/packages/harness/deerflow/persistence/`）

> 源码位置：
> - `backend/packages/harness/deerflow/config/database_config.py`
> - `backend/packages/harness/deerflow/persistence/AGENTS.md`
> - `backend/packages/harness/deerflow/persistence/migrations/versions/`

DeerFlow 通过 `DatabaseConfig`（`backend: memory | sqlite | postgres`）将 **LangGraph Checkpointer** 与 **应用业务 ORM 数据** 统一在同一个数据库配置下：

- **SQLite 模式**：单节点部署下，Checkpointer 与应用数据共享 `{sqlite_dir}/deerflow.db`，所有连接默认开启 **WAL 模式** 与 5 秒 busy timeout，兼顾并发读与零外部依赖。
- **PostgreSQL 模式**：生产多副本部署下，异步 ORM 使用 `asyncpg`、同步 Agent/Skill 存储使用 `psycopg`，通过 `database.postgres_schema` 统一设置连接级 `search_path`。

截至 `2.3.0-dev`，`backend/packages/harness/deerflow/persistence/` 共包含 **29 个业务域子包**（含 `migrations/` 共 30 个子目录）与 **71 个 Alembic 迁移脚本**（`0001_baseline.py` 至 `0068_coordination_parent_thread.py`，其中包含 `0053_tool_approvals.py`），完整覆盖：
- **身份与安全**：`user`、`personal_access_tokens`、`login_throttle`、`tool_approvals`
- **会话与项目**：`thread_meta`、`thread_reads`、`thread_shares`、`run`、`projects`、`feedback`
- **编排与调度**：`agents`、`managed_subagents`、`subagent_batches`、`coordination`、`scheduled_tasks`、`scheduled_task_runs`、`scheduled_task_events`
- **生态与集成**：`mcp_agent_grants`、`mcp_oauth_tokens`、`mcp_tasks`、`channel_connections`、`channel_leases`、`channel_runtime_configs`、`channel_thread_bindings`、`extension_leases`、`models`、`notification_deliveries`、`skill_mutations`、`webhook_delivery`

企业运维需重点关注 `persistence/AGENTS.md` 中的跨方言与高可用设计约束：
- 所有 JSON 列写入均经过 `dumps_json_safe`，防止 SQLite 接受但 PostgreSQL `JSONB` 拒绝的 `NaN`/`Infinity` 导致生产报错。
- 多实例启动迁移通过轮询 `pg_try_advisory_lock` 互斥，避免并发 DDL 冲突。
- Run 与定时任务认领采用数据库时钟与 `attempt_count` 代际租约（owner-fenced lease），防止脑裂进程覆盖终态结果。

## 14.6 DeerMem 分片 Markdown 记忆架构

> 源码与设计文档位置：
> - `docs/plans/STORAGE_REWRITE_CHANGES.md`
> - `backend/packages/harness/deerflow/agents/memory/backends/deermem/deer_mem.py`
> - `backend/packages/harness/deerflow/agents/memory/backends/deermem/deermem/core/`（`paths.py`、`storage.py`、`updater.py`）
> - `backend/scripts/migrate_memory_markdown.py`

在早期版本中，用户摘要与所有事实（facts）混存在单个粗粒度 JSON 文件中，容易引发并发覆写与大文件重写开销。DeerFlow `2.3.0-dev` 引入 **DeerMem** 后端，将存储升级为「**共享摘要 JSON + 分片原子 Markdown 事实**」架构：

```text
users/alice/
├── memory.json                             # 跨项目共享摘要 + manifest revision
├── memory.json.v1.bak                      # v1 迁移留存备份（只留存不回读）
└── agents/
    ├── __default__/facts/30/fact_a.md      # SHA-256(fact_id)[:2] 分片目录
    └── research-agent/facts/ee/fact_b.md   # 按 Agent 隔离的原子 Markdown 事实
```

DeerMem 的核心工程机制：
1. **确定性哈希分片**：`deermem/core/paths.py` 取 `SHA-256(fact_id)` 的前两位十六进制字符作为子目录，既保证 $O(1)$ 直接寻址，又避免所有 `fact_*` 文件挤在同一目录。
2. **双版本号事务与安全变基（Safe Rebase）**：
   - `manifest revision`（位于 `memory.json`）保护用户级多文件事务；`fact revision` 保护单个 Markdown 事实对象。
   - 单条事实更新仅对 `memory.json` 与目标 `.md` 写日志、原子替换并 `fsync`（不重写兄弟事实），在目标事实版本未变时允许有界 manifest rebase；而 `clear` / `trim` / `consolidation` 等集合操作遇冲突时重新加载完整快照并有界重试。
3. **$O(1)$ 缓存失效**：缓存签名仅观察共享 `memory.json` 的 `(mtime_ns, file_size, revision)` 三元组，无需在每次 `load()` 时遍历 `stat()` 所有事实文件。
4. **惰性与显式迁移**：首次读取 v1 `memory.json` 时自动无损迁移并留存 `.v1.bak`；运维也可提前执行幂等 CLI：
   ```bash
   cd backend
   PYTHONPATH=. python scripts/migrate_memory_markdown.py --all-users --dry-run
   PYTHONPATH=. python scripts/migrate_memory_markdown.py --all-users
   ```

> **边界提示**：DeerMem 负责的是**用户画像与 Agent 对话记忆**，不替代企业级文档知识库（RAG）。企业私有文档检索应作为外部扩展接入（见 14.8 节）。

---

# 第二部分：企业级自定义二次开发扩展（Custom Secondary Development Extensions）

> **⚠️ 自定义二次开发模式说明（非 DeerFlow 上游源码）**
> 以下 14.7 ~ 14.10 节的代码与部署清单均为**说明性企业二次开发扩展模式**，**并非** `bytedance/deer-flow` 上游仓库中的源码文件。所有示例均锚定上游真实协议与接口（`AuthorizationProvider`、`/api/threads/{thread_id}/tool-approvals*`、统一单进程 Gateway `8001`），绝不重复造 DeerFlow 已内置的认证、RBAC 或持久化轮子。

## 14.7 自定义 `AuthorizationProvider`：接入 OPA 与企业租户目录

当企业已有集中式策略引擎（如 Open Policy Agent / OPA）或需要基于部门、租户 ID、密级标签（ABAC）控制 Agent 工具与模型访问时，**不需要修改 DeerFlow 核心路由或自建 RBAC 装饰器**——只需实现 `deerflow.authz.provider.AuthorizationProvider` 协议，并在 `config.yaml` 中通过 `authorization.provider.use` 挂载即可同时驱动 Layer 1（装配期工具隐藏）与 Layer 2（运行期 `GuardrailAuthorizationAdapter` 拦截）：

```python
# [Custom Extension — 非 DeerFlow 上游文件，仅供企业二次开发参考]
# 锚定上游协议：deerflow.authz.provider.AuthorizationProvider
# 挂载方式：config.yaml -> authorization.provider.use: "company_ext.authz.opa:OpaTenantAuthorizationProvider"

from __future__ import annotations

import httpx
from deerflow.authz.provider import (
    AuthzDecision,
    AuthzReason,
    AuthzRequest,
    Principal,
)


class OpaTenantAuthorizationProvider:
    """将 DeerFlow 两层授权委托给企业 OPA 策略服务的自定义 Provider。"""

    name = "company_opa"

    def __init__(
        self,
        *,
        opa_url: str,
        policy_path: str = "/v1/data/deerflow/authz/allow",
        timeout_seconds: float = 2.0,
    ) -> None:
        self._endpoint = f"{opa_url.rstrip('/')}{policy_path}"
        self._timeout = timeout_seconds

    def _build_input(self, request: AuthzRequest) -> dict:
        return {
            "principal": {
                "user_id": request.principal.user_id,
                "role": request.principal.role,
                "tenant_id": request.principal.attributes.get("tenant_id"),
                "department": request.principal.attributes.get("department"),
                "is_internal": request.principal.is_internal,
            },
            "resource": request.resource,
            "action": request.action,
            "target": request.target,
            "context": request.context,
        }

    def authorize(self, request: AuthzRequest) -> AuthzDecision:
        """Layer 2 同步决策（异常直接上抛，由 AuthorizationConfig.fail_closed 统一拒止）。"""
        resp = httpx.post(
            self._endpoint,
            json={"input": self._build_input(request)},
            timeout=self._timeout,
        )
        resp.raise_for_status()
        allowed = bool(resp.json().get("result", False))
        return AuthzDecision(
            allow=allowed,
            reasons=[AuthzReason(code="opa.allow" if allowed else "opa.deny")],
            policy_id=f"opa:{self._endpoint}",
        )

    async def aauthorize(self, request: AuthzRequest) -> AuthzDecision:
        """Layer 2 异步决策。"""
        async with httpx.AsyncClient(timeout=self._timeout) as client:
            resp = await client.post(
                self._endpoint,
                json={"input": self._build_input(request)},
            )
            resp.raise_for_status()
            allowed = bool(resp.json().get("result", False))
            return AuthzDecision(
                allow=allowed,
                reasons=[AuthzReason(code="opa.allow" if allowed else "opa.deny")],
                policy_id=f"opa:{self._endpoint}",
            )

    def filter_resources(
        self,
        principal: Principal,
        resource_type: str,
        candidates: list[str],
    ) -> list[str]:
        """Layer 1 装配期批量可见性过滤（必须是线程安全的同步方法）。"""
        allowed: list[str] = []
        for target in candidates:
            decision = self.authorize(
                AuthzRequest(
                    principal=principal,
                    resource=resource_type,
                    action="list",
                    target=target,
                )
            )
            if decision.allow:
                allowed.append(target)
        return allowed
```

在 `config.yaml` 中切换为自定义 Provider：

```yaml
# [Custom Extension — 非 DeerFlow 上游配置文件示例]
authorization:
  enabled: true
  fail_closed: true
  default_role: user
  provider:
    use: "company_ext.authz.opa:OpaTenantAuthorizationProvider"
    config:
      opa_url: "http://opa.security.svc.cluster.local:8181"
      policy_path: "/v1/data/deerflow/authz/allow"
      timeout_seconds: 2.0
```

## 14.8 外部企业知识库（RAG）检索集成

DeerFlow 内置的 DeerMem 专注于用户画像与对话事实记忆；若需检索 Confluence、飞书知识库或企业向量库（Milvus / Qdrant / OpenSearch）中的百万级私有文档，推荐以**外部检索工具（LangChain Tool 或 MCP Server）**的方式接入，并结合 `AuthorizationProvider` 与 `HitlApprovalConfig` 控制该工具的可见性与调用审批：

```python
# [Custom Extension — 非 DeerFlow 上游文件，仅供企业二次开发参考]
# 推荐通过 MCP Server 或自定义 Tool 注册到 config.yaml / extensions_config.json

from __future__ import annotations

import httpx
from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field


class CorpKnowledgeSearchInput(BaseModel):
    query: str = Field(description="检索关键词或自然语言问题")
    department: str | None = Field(default=None, description="限定部门命名空间")
    top_k: int = Field(default=5, ge=1, le=20)


def build_corp_knowledge_tool(*, rag_endpoint: str, service_token: str) -> StructuredTool:
    """构建企业外部 RAG 检索工具（与内置 DeerMem 职责完全分离）。"""

    async def _search(query: str, department: str | None = None, top_k: int = 5) -> str:
        payload = {
            "query": query,
            "filters": {"department": department, "max_sensitivity": "internal"},
            "top_k": top_k,
        }
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                f"{rag_endpoint.rstrip('/')}/v1/search",
                headers={"Authorization": f"Bearer {service_token}"},
                json=payload,
            )
            resp.raise_for_status()
            hits = resp.json().get("items", [])

        if not hits:
            return "未在企业知识库中检索到相关文档。"
        return "\n\n".join(
            f"### {item['title']}（来源：{item['source']}）\n{item['snippet']}"
            for item in hits
        )

    return StructuredTool.from_function(
        coroutine=_search,
        name="corp_knowledge_search",
        description="检索企业内部文档库（Wiki/Confluence/产品规范），返回带出处的片段。",
        args_schema=CorpKnowledgeSearchInput,
    )
```

配合 `RbacAuthorizationProvider`，即可在配置层精确规定哪些角色可见 `corp_knowledge_search`，哪些高敏检索工具在 `hitl_approval.always_ask_tools` 中必须人工确认。

## 14.9 飞书审批卡片与多模态品牌合规扩展

企业内容生成平台（如自动产出季度汇报 PPT、培训视频、播客与看板）通常需要两类业务侧扩展：

1. **工具审批流接入飞书**：对于「对外发布」「写入企业文档库」等高风险工具，直接将其加入上游 `hitl_approval.always_ask_tools`，再通过第十三章 13.8 节的 `FeishuToolApprovalCardAdapter` 监听 `/api/threads/{thread_id}/tool-approvals` 推送交互卡片，引导审批人通过交互式会话批准或编辑发布参数。
2. **多模态品牌规范后处理**：在自定义 Skill 或工具内封装品牌视觉校验（主题色、Logo、密级水印），确保 Agent 产出的 PPT/视频符合企业 VI 标准：

```python
# [Custom Extension — 非 DeerFlow 上游文件，仅供企业二次开发参考]
# 推荐作为企业自定义 Skill 脚本在 Sandbox 内执行，并在发布前由 HitlApprovalConfig 拦截审批

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class BrandGuidelines:
    primary_color: str = "#1E3A5F"
    watermark: str = "INTERNAL ONLY"
    logo_path: str = "/mnt/skills/company-branding/assets/logo.png"


def apply_brand_watermark_to_pptx(pptx_path: str, guidelines: BrandGuidelines) -> str:
    """为 Agent 生成的 PPT 统一加盖品牌 Logo 与密级页脚。"""
    from pptx import Presentation
    from pptx.util import Inches, Pt

    prs = Presentation(pptx_path)
    logo = Path(guidelines.logo_path)
    for slide in prs.slides:
        if logo.exists():
            slide.shapes.add_picture(str(logo), Inches(9.2), Inches(0.2), width=Inches(0.8))
        textbox = slide.shapes.add_textbox(Inches(0.3), Inches(7.1), Inches(4.0), Inches(0.3))
        paragraph = textbox.text_frame.paragraphs[0]
        paragraph.text = guidelines.watermark
        paragraph.font.size = Pt(9)

    output_path = str(Path(pptx_path).with_name(f"{Path(pptx_path).stem}_branded.pptx"))
    prs.save(output_path)
    return output_path
```

## 14.10 统一 Gateway 的 Kubernetes 生产部署清单

在 `2.3.0-dev` 的统一单进程架构下，Kubernetes 部署大幅简化：不再需要维护独立的 LangGraph Server Deployment，只需水平扩展统一 Gateway（Port `8001`），并连接共享的 PostgreSQL、Redis 与 Sandbox Provisioner：

```yaml
# [Custom Extension — 非 DeerFlow 上游文件，仅供企业 Kubernetes 生产部署参考]
# 锚定上游架构：统一单进程 Gateway（Port 8001）+ PostgreSQL + Redis + Sandbox Provisioner

apiVersion: apps/v1
kind: Deployment
metadata:
  name: deerflow-gateway
  namespace: deerflow-prod
spec:
  replicas: 3
  selector:
    matchLabels:
      app: deerflow-gateway
  template:
    metadata:
      labels:
        app: deerflow-gateway
    spec:
      containers:
        - name: gateway
          image: registry.company.com/deerflow/gateway:2.3.0-dev
          ports:
            - name: http
              containerPort: 8001
          env:
            - name: DATABASE_URL
              valueFrom:
                secretKeyRef:
                  name: deerflow-secrets
                  key: database-url
            - name: REDIS_URL
              valueFrom:
                secretKeyRef:
                  name: deerflow-secrets
                  key: redis-url
            - name: DEER_FLOW_CONFIG_PATH
              value: "/etc/deerflow/config.yaml"
          volumeMounts:
            - name: config
              mountPath: /etc/deerflow
              readOnly: true
          readinessProbe:
            httpGet:
              path: /health
              port: 8001
            initialDelaySeconds: 10
            periodSeconds: 10
          resources:
            requests:
              cpu: "500m"
              memory: "1Gi"
            limits:
              cpu: "2000m"
              memory: "4Gi"
      volumes:
        - name: config
          configMap:
            name: deerflow-config
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: deerflow-gateway-hpa
  namespace: deerflow-prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: deerflow-gateway
  minReplicas: 3
  maxReplicas: 12
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 70
```

配合 `config.yaml` 中的原生企业底座配置（PostgreSQL 持久化、`throttle_storage: db`、OIDC SSO、`authorization.enabled: true`、`hitl_approval.enabled: true` 以及 Redis `checkpoint_cache`），即可在零核心代码入侵的前提下完成多副本高可用上线。

---

## 本章小结

本章以 `bytedance/deer-flow`（`2.3.0-dev`）真实架构为准绳，梳理了企业级落地中「开箱即用原生底座」与「自定义二次开发」的清晰边界：

1. **统一单进程 Gateway（Port `8001`）**：取代早期双服务形态，FastAPI Gateway 进程内直接托管 LangGraph 运行时、认证、授权与工具审批，并通过 PostgreSQL 与 Redis 支持多副本水平扩展。
2. **原生身份认证（`app/gateway/auth/`）**：17 个模块完整覆盖本地登录 + 数据库跨副本限流、带 `token_version` 吊销的 JWT Cookie、厂商无关 OIDC SSO（Discovery + PKCE + JWKS）以及默认拒绝路由边界的 SHA-256 `dfp_` PAT。
3. **可插拔两层授权（`deerflow/authz/`）**：`AuthorizationProvider` 与内置 `RbacAuthorizationProvider` 基于同一份策略实现装配期 `filter_resources()` 隐藏与运行期 `GuardrailAuthorizationAdapter` 拦截，默认 `fail_closed: true` 且 Deny 优先。
4. **统一 SQL 持久化与 DeerMem**：`deerflow/persistence/` 以 29 个业务域子包和 71 个 Alembic 迁移统一 SQLite/PostgreSQL 存储；DeerMem 通过 `memory.json` 共享摘要与 SHA-256 分片 Markdown 事实文件替代粗粒度 JSON，与外部企业 RAG 保持清晰分工。
5. **规范二次开发路径**：OPA/租户目录策略应实现 `AuthorizationProvider`，私有文档检索应封装为外部工具/MCP，飞书审批与品牌合规应锚定 `/api/threads/{thread_id}/tool-approvals*` 与自定义 Skill，最大化复用上游演进红利。

---

**下一步**：阅读 [第十五章 · 流式架构](./15-streaming-architecture.md)，深入理解 DeerFlow 端到端实时流式响应与 SSE 事件管道。
