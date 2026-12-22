# 第八章 · Sandbox 沙箱执行环境

> **本章目标**：
> 1. 掌握 Sandbox 的安全边界与 fail-closed `is_host_bash_allowed()` 门控机制
> 2. 理解零 I/O、无 SDK 依赖的 Provider Catalog 与 8 个内置 Provider 的解析与能力声明
> 3. 掌握生产级沙箱生命周期特性：AIO 崩溃恢复与隔离区（Quarantine）、K8s Pod 加固、Redis Cluster 共享所有权与容量溢出策略

## 8.1 设计目标

DeerFlow 的 Sandbox 系统解决一个核心问题：**如何在安全隔离的环境中执行 AI Agent 生成的代码与文件操作？**

核心目标：
1. **隔离性（Fail-Closed）** — 默认拒绝宿主机 Shell 执行，`LocalSandboxProvider` 仅提供工作区文件工具；Bash 执行必须由隔离型 Provider 承载
2. **可控性** — 可限制容器/Pod 资源、出站网络、能力集（Capabilities）与并发容量
3. **一致性** — 不同执行环境（本地容器、K8s Pod、云端无服务器沙箱）向 Agent 暴露统一的虚拟路径与工具契约
4. **可观测与可恢复性** — 执行过程可审计，多实例共享所有权可协调，容器崩溃后可基于代际（Generation）安全恢复

## 8.2 分层架构与 8-Provider 生态

DeerFlow 2.3 将沙箱能力划分为 **Catalog 预构造能力解析层**、**`SandboxProvider` 抽象层**与 **8 个内置 Provider 实现**：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                       DeerFlow Sandbox Architecture                     │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                         │
│   ┌─────────────────────────────────────────────────────────────────┐   │
│   │  Layer 1: SDK-Free Provider Catalog (sandbox/catalog.py)        │   │
│   │  - resolve_sandbox_descriptor()   - resolve_sandbox_factory_path() │
│   │  - resolve_sandbox_capabilities() - _FAIL_CLOSED_CAPABILITIES   │   │
│   └───────────────────────────────┬─────────────────────────────────┘   │
│                                   │ 零 I/O 能力门控 / 延迟类解析         │
│                                   ▼                                     │
│   ┌─────────────────────────────────────────────────────────────────┐   │
│   │  Layer 2: SandboxProvider (抽象接口 + 租约与实例恢复契约)        │   │
│   │  acquire() / get() / release() / acquire_instance() / shutdown()│   │
│   └───────────────────────────────┬─────────────────────────────────┘   │
│                                   │                                     │
│         ┌─────────────────────────┼─────────────────────────┐           │
│         ▼                         ▼                         ▼           │
│  ┌──────────────┐       ┌──────────────────┐      ┌──────────────────┐  │
│  │ 本地工作区    │       │ 容器 / 微虚拟机   │      │ 云端 / 远程沙箱   │  │
│  │              │       │                  │      │                  │  │
│  │ • local      │       │ • aio (Docker /  │      │ • vefaas         │  │
│  │  (仅文件工具) │       │   Apple / K8s)   │      │ • opensandbox    │  │
│  │              │       │ • boxlite        │      │ • e2b            │  │
│  │              │       │                  │      │ • boxd  • tenki  │  │
│  └──────────────┘       └──────────────────┘      └──────────────────┘  │
│                                                                         │
└─────────────────────────────────────────────────────────────────────────┘
```

## 8.3 Sandbox 接口定义

> **💡 最佳实践**：实现自定义 Sandbox Provider 时，务必正确处理 `release()` 的幂等性。同一 sandbox 被多次释放不应报错，也不应导致资源泄漏。

```python
# packages/harness/deerflow/sandbox/sandbox.py

class Sandbox(ABC):
    """
    Sandbox 抽象基类
    """
    
    @property
    @abstractmethod
    def id(self) -> str:
        """沙箱唯一标识"""
        pass
    
    @property
    @abstractmethod
    def type(self) -> str:
        """沙箱类型: local, docker, provisioner"""
        pass
    
    @abstractmethod
    async def execute_command(
        self,
        command: str,
        timeout: Optional[int] = None
    ) -> CommandResult:
        """
        执行命令
        """
        pass
    
    @abstractmethod
    async def read_file(
        self,
        path: str,
        start_line: Optional[int] = None,
        end_line: Optional[int] = None
    ) -> str:
        """
        读取文件
        """
        pass
    
    @abstractmethod
    async def write_file(
        self,
        path: str,
        content: str,
        append: bool = False
    ) -> None:
        """
        写入文件
        """
        pass
    
    @abstractmethod
    async def list_dir(
        self,
        path: str,
        max_depth: int = 2
    ) -> List[DirEntry]:
        """
        列出目录
        """
        pass


class SandboxProvider(ABC):
    """
    Sandbox 提供者抽象
    """
    
    @abstractmethod
    async def acquire(self) -> Sandbox:
        """
        获取沙箱实例
        """
        pass
    
    @abstractmethod
    async def release(self, sandbox: Sandbox) -> None:
        """
        释放沙箱实例
        """
        pass
    
    @abstractmethod
    async def get(self, sandbox_id: str) -> Optional[Sandbox]:
        """
        获取现有沙箱
        """
        pass
```

## 8.4 Sandbox Provider 模式

### 8.4.1 SandboxProvider 抽象基类

```python
# packages/harness/deerflow/sandbox/sandbox_provider.py

from abc import ABC, abstractmethod
from deerflow.sandbox.sandbox import Sandbox


class SandboxProvider(ABC):
    """Abstract base class for sandbox providers"""

    @abstractmethod
    def acquire(self, thread_id: str | None = None) -> str:
        """Acquire a sandbox environment and return its ID.

        Returns:
            The ID of the acquired sandbox environment.
        """
        pass

    @abstractmethod
    def get(self, sandbox_id: str) -> Sandbox | None:
        """Get a sandbox environment by ID.

        Args:
            sandbox_id: The ID of the sandbox environment to retain.
        """
        pass

    @abstractmethod
    def release(self, sandbox_id: str) -> None:
        """Release a sandbox environment.

        Args:
            sandbox_id: The ID of the sandbox environment to destroy.
        """
        pass
```

### 8.4.2 零 I/O、无 SDK 依赖的 Provider Catalog

在早期版本中，判断沙箱能力或解析 `sandbox.use` 容易在事件循环上触发模块导入或第三方 SDK 加载。上游 DeerFlow 在 `backend/packages/harness/deerflow/sandbox/catalog.py` 中引入了**严格零 I/O、无 SDK 依赖的 Provider Catalog**：

- **纯内存元数据**：`catalog.py` 在导入、描述符查找和能力解析阶段**绝不导入** `deerflow.community.*`、`deerflow.sandbox.local.*` 或任何第三方云沙箱 SDK。
- **事件循环安全**：工具装配、Subagent 装配和预热判断都在 asyncio 事件循环上执行，`resolve_sandbox_capabilities()` 保证纯内存计算、零阻塞。

核心数据结构与解析函数：

```python
# backend/packages/harness/deerflow/sandbox/catalog.py

@dataclass(frozen=True, slots=True)
class SandboxCapabilities:
    """从 sandbox 配置解析出的预构造能力（Layer 1）"""

    supports_isolated_bash: bool
    supports_prewarm: bool
    lark_cli_runtime_mode: LarkCliRuntimeMode  # "none" | "local_mount" | "remote_probe"


@dataclass(frozen=True, slots=True)
class SandboxProviderDescriptor:
    """无 SDK 依赖的 Provider 元数据描述符"""

    id: str
    display_name: str
    factory: str  # 延迟解析的类路径字符串 "pkg.mod:ClassName"
    resolve_capabilities: Callable[[SandboxConfig | Any], SandboxCapabilities]
    class_path_aliases: tuple[str, ...] = ()
    validate_config: str | None = None
    probe_readiness: str | None = None


_FAIL_CLOSED_CAPABILITIES = SandboxCapabilities(
    supports_isolated_bash=False,
    supports_prewarm=False,
    lark_cli_runtime_mode="none",
)
_LOCAL_CAPABILITIES = _FAIL_CLOSED_CAPABILITIES
```

Catalog 暴露了三个核心解析入口：

| 函数 | 职责 | 异常 / 边界行为 |
|------|------|----------------|
| `resolve_sandbox_descriptor(use)` | 将短 ID、规范 `factory` 路径或旧版 `class_path_aliases` 解析为 `SandboxProviderDescriptor` | 空白、未知短 ID、未注册自定义路径返回 `None` |
| `resolve_sandbox_factory_path(use)` | 将 `sandbox.use` 规范化为 `pkg.mod:ClassName` 工厂路径 | 已注册短 ID/别名映射到 `descriptor.factory`；合法未注册路径原样透传；空白、非法路径、未知短 ID 抛出 `ValueError` |
| `resolve_sandbox_capabilities(sandbox_config)` | 无 I/O 解析有效 `SandboxCapabilities` | `sandbox_config` 缺失、空白、未知短 ID、格式错误或 `deerflow.sandbox.local` 命名空间下任意路径均返回 `_FAIL_CLOSED_CAPABILITIES` |

### 8.4.3 8 个内置 Sandbox Provider 一览

`_BUILTIN_SANDBOX_DESCRIPTORS` 注册了全部 8 个内置 Provider，支持短 ID 与规范 `sandbox.use` 类路径：

| 短 ID | 显示名 | 规范 `sandbox.use` 工厂路径 | `supports_isolated_bash` | `supports_prewarm` | 典型部署形态 |
|-------|--------|-----------------------------|--------------------------|--------------------|--------------|
| `local` | Local | `deerflow.sandbox.local:LocalSandboxProvider` | `False`（仅文件工具） | `False` | 本地工作区文件读写，不提供 Bash |
| `aio` | AIO | `deerflow.community.aio_sandbox:AioSandboxProvider` | `True` | `True` | Docker / Apple Container 或 K8s Provisioner |
| `vefaas` | VeFaaS | `deerflow.community.vefaas_sandbox:VeFaaSSandboxProvider` | `True` | `True` | BytePlus veFaaS 无服务器云端 AIO 沙箱 |
| `opensandbox` | OpenSandbox | `deerflow.community.opensandbox:OpenSandboxProvider` | `True` | `False` | OpenSandbox 远程/K8s 沙箱服务 |
| `e2b` | E2B | `deerflow.community.e2b_sandbox:E2BSandboxProvider` | `True` | `False` | E2B 云端 Firecracker 微虚拟机 |
| `boxlite` | BoxLite | `deerflow.community.boxlite:BoxliteProvider` | `True` | `False` | BoxLite OCI 轻量微虚拟机 |
| `boxd` | boxd | `deerflow.community.boxd_sandbox:BoxdSandboxProvider` | `True` | `False` | boxd 托管隔离虚拟机 |
| `tenki` | Tenki | `deerflow.community.tenki:TenkiSandboxProvider` | `True` | `False` | Tenki 云端沙箱（SDK 1.4.0+） |

> **⚠️ Phase 1 兼容提示**：Python 侧的 `catalog.py` 已同时识别上述 8 个短 ID 与完整类路径，但 Docker Compose 启动脚本（`make docker-start` / `scripts/sandbox-mode.sh`）、诊断/向导脚本（`scripts/doctor.py`、`scripts/setup_wizard.py`）及部分预热与 Provisioner 启动检查仍要求完整 `pkg.mod:ClassName` 路径。因此在 `config.yaml` 中建议优先填写规范完整类路径；修改 `sandbox.use` 后需重启 Gateway 使单例和能力检测保持一致。

### 8.4.4 Provider 单例管理与动态解析

`get_sandbox_provider()` 先通过 `resolve_sandbox_factory_path()` 规范化 `config.sandbox.use`，再调用 `resolve_class()` 在锁外完成模块导入与实例化，最后用 `_provider_lock` 原子提交单例（若发生并发竞争，丢弃落败方并调用其 `shutdown()` 防止后台线程泄漏）：

```python
# backend/packages/harness/deerflow/sandbox/sandbox_provider.py

def get_sandbox_provider(**kwargs) -> SandboxProvider:
    global _default_sandbox_provider, _default_sandbox_factory_path
    with _provider_lock:
        if _default_sandbox_provider is not None:
            return _default_sandbox_provider

    config = get_app_config()
    factory_path = resolve_sandbox_factory_path(config.sandbox.use)
    cls = resolve_class(factory_path, SandboxProvider)
    provider = cls(**kwargs)

    with _provider_lock:
        if _default_sandbox_provider is None:
            _default_sandbox_provider = provider
            _default_sandbox_factory_path = factory_path
            return provider
        winner = _default_sandbox_provider

    if hasattr(provider, "shutdown"):
        provider.shutdown()
    return winner
```

通过 `SandboxConfig` 顶层扁平字段即可切换与配置不同 Provider（无需嵌套 `docker:` 或 `provisioner:` 块）：

```yaml
# config.yaml - 本地工作区（默认，仅文件工具）
sandbox:
  use: deerflow.sandbox.local:LocalSandboxProvider
```

```yaml
# config.yaml - 容器化 AIO 沙箱（本地 Docker / Apple Container）
sandbox:
  use: deerflow.community.aio_sandbox:AioSandboxProvider
  image: enterprise-public-cn-beijing.cr.volces.com/vefaas-public/all-in-one-sandbox:1.11.0
  port: 8080
  replicas: 3
  idle_timeout: 600
  auto_restart: true
```

Provider 发现与 Catalog 机制的优势：
1. **零 I/O 能力门控** — 事件循环上的安全与装配检查不加载重型 SDK
2. **解耦可扩展** — 第三方自定义 `pkg.mod:Class` Provider 可通过类属性 `supports_isolated_bash: bool` 显式声明隔离能力
3. **配置驱动** — 统一通过顶层 `sandbox.use` 与扁平 `SandboxConfig` 字段切换实现


## 8.5 Sandbox 中间件与生命周期

### 8.5.1 SandboxMiddleware 实现

```python
# packages/harness/deerflow/sandbox/middleware.py

import logging
from typing import NotRequired, override

from langchain.agents import AgentState
from langchain.agents.middleware import AgentMiddleware
from langgraph.runtime import Runtime

from deerflow.agents.thread_state import SandboxState, ThreadDataState
from deerflow.sandbox import get_sandbox_provider

logger = logging.getLogger(__name__)


class SandboxMiddlewareState(AgentState):
    """Compatible with the `ThreadState` schema."""

    sandbox: NotRequired[SandboxState | None]
    thread_data: NotRequired[ThreadDataState | None]


class SandboxMiddleware(AgentMiddleware[SandboxMiddlewareState]):
    """Create a sandbox environment and assign it to an agent.

    Lifecycle Management:
    - With lazy_init=True (default): Sandbox is acquired on first tool call
    - With lazy_init=False: Sandbox is acquired on first agent invocation (before_agent)
    - Sandbox is reused across multiple turns within the same thread
    - Sandbox is NOT released after each agent call to avoid wasteful recreation
    - Cleanup happens at application shutdown via SandboxProvider.shutdown()
    """

    state_schema = SandboxMiddlewareState

    def __init__(self, lazy_init: bool = True):
        """Initialize sandbox middleware.

        Args:
            lazy_init: If True, defer sandbox acquisition until first tool call.
                      If False, acquire sandbox eagerly in before_agent().
                      Default is True for optimal performance.
        """
        super().__init__()
        self._lazy_init = lazy_init

    def _acquire_sandbox(self, thread_id: str) -> str:
        provider = get_sandbox_provider()
        sandbox_id = provider.acquire(thread_id)
        logger.info(f"Acquiring sandbox {sandbox_id}")
        return sandbox_id
```

### 8.5.2 lazy_init 机制

`lazy_init` 控制沙箱的初始化时机：

| 模式 | 初始化时机 | 适用场景 |
|------|-----------|---------|
| `lazy_init=True` (默认) | 首次工具调用时 | 多数 Agent 调用不需要沙箱，节省资源 |
| `lazy_init=False` | Agent 调用前 | 确定每次都需要沙箱，减少首次调用延迟 |

**延迟初始化（默认）：**
```python
@override
def before_agent(self, state: SandboxMiddlewareState, runtime: Runtime) -> dict | None:
    # Skip acquisition if lazy_init is enabled
    if self._lazy_init:
        return super().before_agent(state, runtime)
    
    # Eager initialization (original behavior)
    if "sandbox" not in state or state["sandbox"] is None:
        thread_id = (runtime.context or {}).get("thread_id")
        if thread_id is None:
            return super().before_agent(state, runtime)
        sandbox_id = self._acquire_sandbox(thread_id)
        logger.info(f"Assigned sandbox {sandbox_id} to thread {thread_id}")
        return {"sandbox": {"sandbox_id": sandbox_id}}
    return super().before_agent(state, runtime)
```

**立即初始化：**
```python
# 配置 lazy_init=False
middleware = SandboxMiddleware(lazy_init=False)

# 工作流程：
# 1. Agent 被调用
# 2. before_agent() 立即获取沙箱
# 3. 工具执行使用已有沙箱
# 4. after_agent() 可选择释放或保留沙箱
```

### 8.5.3 生命周期钩子

**before_agent() — Agent 执行前：**
```python
@override
def before_agent(self, state: SandboxMiddlewareState, runtime: Runtime) -> dict | None:
    if self._lazy_init:
        # 延迟模式：不获取沙箱，由工具调用时处理
        return super().before_agent(state, runtime)
    
    # 立即模式：检查并获取沙箱
    if "sandbox" not in state or state["sandbox"] is None:
        thread_id = (runtime.context or {}).get("thread_id")
        if thread_id is None:
            return super().before_agent(state, runtime)
        
        sandbox_id = self._acquire_sandbox(thread_id)
        logger.info(f"Assigned sandbox {sandbox_id} to thread {thread_id}")
        
        # 返回状态更新
        return {"sandbox": {"sandbox_id": sandbox_id}}
    
    return super().before_agent(state, runtime)
```

**after_agent() — Agent 执行后：**
```python
@override
def after_agent(self, state: SandboxMiddlewareState, runtime: Runtime) -> dict | None:
    # 从状态中释放沙箱
    sandbox = state.get("sandbox")
    if sandbox is not None:
        sandbox_id = sandbox["sandbox_id"]
        logger.info(f"Releasing sandbox {sandbox_id}")
        get_sandbox_provider().release(sandbox_id)
        return None

    # 从 runtime context 释放沙箱
    if (runtime.context or {}).get("sandbox_id") is not None:
        sandbox_id = runtime.context.get("sandbox_id")
        logger.info(f"Releasing sandbox {sandbox_id} from context")
        get_sandbox_provider().release(sandbox_id)
        return None

    # No sandbox to release
    return super().after_agent(state, runtime)
```

### 8.5.4 沙箱获取和释放时机

完整生命周期流程：

```
┌─────────────────────────────────────────────────────────────────┐
│                     Sandbox 生命周期流程                          │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  lazy_init=True (默认)                                           │
│  ───────────────────                                             │
│                                                                  │
│   Agent 调用 ──→ before_agent() ──→ 跳过获取                      │
│       │                                                          │
│       ▼                                                          │
│   工具调用 ──→ 检查沙箱状态                                        │
│       │                                                          │
│       ├── 无沙箱 ──→ acquire() ──→ 创建/获取沙箱                   │
│       │                                                          │
│       ▼                                                          │
│   工具执行 ◄────── 使用沙箱执行命令                                │
│       │                                                          │
│       ▼                                                          │
│   Agent 结束 ──→ after_agent() ──→ release() ──→ 释放沙箱         │
│                                                                  │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  lazy_init=False                                                 │
│  ───────────────                                                 │
│                                                                  │
│   Agent 调用 ──→ before_agent() ──→ acquire() ──→ 立即获取沙箱    │
│       │                                                          │
│       ▼                                                          │
│   工具调用 ──→ 直接使用已有沙箱                                   │
│       │                                                          │
│       ▼                                                          │
│   Agent 结束 ──→ after_agent() ──→ release() ──→ 释放沙箱         │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

关键点：
1. **线程级别复用** — 同一线程内的多次工具调用共享同一个沙箱
2. **自动释放** — Agent 结束时自动调用 `release()`
3. **状态持久化** — 沙箱状态保存在 `ThreadState` 中


## 8.6 Fail-Closed 安全检查机制

### 8.6.1 `is_host_bash_allowed()` Fail-Closed 门控

上游 DeerFlow 在 `backend/packages/harness/deerflow/sandbox/security.py` 中移除了本地宿主机 Bash 的放行开关，改为严格 **fail-closed（默认拒绝）** 的能力门控：

```python
# backend/packages/harness/deerflow/sandbox/security.py

from collections.abc import Mapping

from deerflow.config import get_app_config
from deerflow.config.sandbox_config import is_local_sandbox_use
from deerflow.sandbox.catalog import resolve_sandbox_capabilities

LOCAL_HOST_BASH_DISABLED_MESSAGE = (
    "Host bash execution is disabled for LocalSandboxProvider. "
    "Select an isolated sandbox provider to use bash."
)

LOCAL_BASH_SUBAGENT_DISABLED_MESSAGE = (
    "Bash subagent is disabled for LocalSandboxProvider. "
    "Select an isolated sandbox provider to use the bash subagent."
)


def uses_local_sandbox_provider(config=None) -> bool:
    """Return True when the active sandbox provider is the host-local provider."""
    if config is None:
        config = get_app_config()

    sandbox_cfg = getattr(config, "sandbox", None)
    sandbox_use = (
        sandbox_cfg.get("use", "")
        if isinstance(sandbox_cfg, Mapping)
        else getattr(sandbox_cfg, "use", "")
    )
    return is_local_sandbox_use(sandbox_use)


def is_host_bash_allowed(config=None) -> bool:
    """Return whether the configured provider makes bash available to agents."""
    if config is None:
        config = get_app_config()

    sandbox_cfg = getattr(config, "sandbox", None)
    if sandbox_cfg is None:
        return False
    return resolve_sandbox_capabilities(sandbox_cfg).supports_isolated_bash
```

关键安全行为（所有异常或非隔离情形统一收口到 `_FAIL_CLOSED_CAPABILITIES`，即 `supports_isolated_bash=False`）：

1. **`sandbox_cfg is None`**：直接返回 `False`，不会回退为允许执行。
2. **空白、未知短 ID 或非法类路径**：`resolve_sandbox_capabilities()` 返回 `_FAIL_CLOSED_CAPABILITIES`（`supports_isolated_bash=False`）。
3. **`LocalSandboxProvider`（含 `local` 短 ID 及 `deerflow.sandbox.local` 命名空间下任意路径）**：映射为 `_LOCAL_CAPABILITIES`（即 `_FAIL_CLOSED_CAPABILITIES`），**始终禁用 Bash 工具与 Bash Subagent**。
4. **已注册的 7 个隔离型 Provider**（`aio`、`vefaas`、`opensandbox`、`e2b`、`boxlite`、`boxd`、`tenki`）：`supports_isolated_bash=True`，允许在各自隔离环境中执行 Bash。
5. **未注册的外部自定义 `pkg.mod:Class` Provider**：可在 `SandboxProvider` 子类上声明布尔类属性 `supports_isolated_bash`。若模块已加载或实例已初始化，门控直接遵循该声明；未加载且未声明时仅在过渡期记录一次性警告并暂时放行（后续小版本将改为 fail-closed）。

### 8.6.2 `sandbox.allow_host_bash` 已弃用并被忽略

在 `backend/packages/harness/deerflow/config/sandbox_config.py` 中，`SandboxConfig.allow_host_bash` 已标记为 `deprecated=True`，仅保留用于兼容旧版配置文件加载，**`LocalSandboxProvider` 会完全忽略该字段**：

```python
# backend/packages/harness/deerflow/config/sandbox_config.py

allow_host_bash: bool = Field(
    default=False,
    deprecated=True,
    description="Legacy setting accepted for compatibility. Bash requires an isolated sandbox provider.",
)

@field_validator("allow_host_bash")
@classmethod
def _warn_legacy_host_bash(cls, value: bool, info: ValidationInfo) -> bool:
    if value and is_local_sandbox_use(info.data.get("use", "")):
        logger.warning(
            "LocalSandboxProvider ignores deprecated sandbox.allow_host_bash. "
            "To run Bash commands, select an isolated sandbox provider such as "
            "AioSandboxProvider via sandbox.use and remove sandbox.allow_host_bash."
        )
    return value
```

> **⚠️ 迁移注意**：
> - 不要再依赖 `allow_host_bash: true` 在宿主机上运行 Bash；需要 Bash 能力时，必须将 `sandbox.use` 切换为隔离型 Provider（如 `deerflow.community.aio_sandbox:AioSandboxProvider`）。
> - `SandboxConfig` 中不存在命令级白名单/黑名单配置键；命令级风险拦截与审计由后文 §8.12 的 `SandboxAuditMiddleware` 在运行时完成。

### 8.6.3 门控决策流程

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                    is_host_bash_allowed() 决策流程                       │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                         │
│   读取 config.sandbox                                                    │
│       │                                                                 │
│       ├── sandbox_cfg is None ──────────────────→ ✗ False (fail-closed) │
│       │                                                                 │
│       ▼                                                                 │
│   resolve_sandbox_capabilities(sandbox_cfg)                             │
│       │                                                                 │
│       ├── 空白 / 未知短 ID / 非法路径 ───────────→ ✗ False (fail-closed) │
│       │                                                                 │
│       ├── local / deerflow.sandbox.local:* ─────→ ✗ False               │
│       │     (忽略已弃用的 allow_host_bash)         仅保留工作区文件工具   │
│       │                                                                 │
│       └── aio / vefaas / opensandbox / e2b /                            │
│           boxlite / boxd / tenki ───────────────→ ✓ True (隔离环境 Bash) │
│                                                                         │
└─────────────────────────────────────────────────────────────────────────┘
```

安全最佳实践：
1. **隔离优先** — 任何需要运行代码或 Shell 命令的场景，始终通过 `sandbox.use` 选择隔离型 Provider（如 AIO、BoxLite、E2B、OpenSandbox、VeFaaS 等）。
2. **明确本地边界** — 使用 `LocalSandboxProvider` 时，仅用于受控工作区文件读写与 Skill 浏览，并清理遗留的 `allow_host_bash` 配置。
3. **纵深防御** — 结合 `SandboxAuditMiddleware`、容器出站网络策略（`sandbox.network`）与 K8s Pod 加固共同构建安全边界。


## 8.7 Local Sandbox（仅工作区文件工具）

### 8.7.1 实现原理与安全边界

`LocalSandboxProvider`（`backend/packages/harness/deerflow/sandbox/local/local_sandbox_provider.py`）声明 `supports_isolated_bash = False`、`uses_thread_data_mounts = True`。上游已彻底移除本地宿主机 Bash 执行能力，**`LocalSandboxProvider` 仅提供工作区文件工具（`read_file`、`write_file`、`str_replace`、`ls`、`glob`、`grep` 等）**：

- **按线程隔离路径映射**：`acquire(thread_id, user_id=...)` 为每个 `(user_id, thread_id)` 构建独立的 `LocalSandbox`（ID 为 `local:{user_id}:{thread_id}`），把虚拟路径 `/mnt/user-data/{workspace,uploads,outputs}`、`/mnt/acp-workspace` 与受管 `/mnt/skills` 投影映射到对应线程的宿主机目录。
- **有界 LRU 缓存**：内部通过 `OrderedDict` 维护线程沙箱缓存（默认上限 `DEFAULT_MAX_CACHED_THREAD_SANDBOXES = 256`），并发访问由 `threading.Lock` 串行化，防止长运行 Gateway 内存无限增长。
- **安全文件语义**：本地 `read_file` / `download_file` 仅接受常规文件（拒绝命名管道阻塞）；Linux/macOS 上的 `write_file` 覆盖与 `str_replace` 先暂存完整文本、校验权限并迁移元数据后再原子替换。

### 8.7.2 适用场景

- **文档与代码编辑型工作流** — 只需读写工作区文件、浏览 Skill，不需要执行 Shell 命令。
- **零容器依赖的轻量开发环境** — 本地无需安装 Docker 或配置云端沙箱即可运行纯文件工具链路。

## 8.8 AIO Container Sandbox 与崩溃恢复

### 8.8.1 `AioSandboxProvider` 与 `auto_restart`

`AioSandboxProvider`（`deerflow.community.aio_sandbox:AioSandboxProvider`）是 DeerFlow 的标准容器沙箱 Provider，支持本地容器运行时（Docker / Apple Container）以及远程 Kubernetes Provisioner 模式。

默认开启 **`auto_restart: true`**（启动期生效）：当缓存中的容器在复用前被检测到崩溃或退出时，`AioSandboxProvider` 会自动替换故障容器，避免后续工具调用持续命中失效连接。若运维希望跳过基于存活探针的自动替换，可显式设置 `auto_restart: false`。

### 8.8.2 代际绑定（Generation-Bound）崩溃恢复与隔离区（Quarantine）

在生产环境中，容器可能出现连接中断、停止超时或“命令已提交但回执丢失”等不确定状态。`AioSandboxProvider` 实现了 `SandboxProvider` 的实例恢复契约（`supports_instance_recovery = True`，包含 `acquire_instance` / `report_failure` / `release_instance`）：

1. **代际标识校验**：
   - 本地 Docker 记录完整容器 ID（以及受限网络模式下的 proxy 与网络物理 ID）；Apple Container 每次启动写入唯一的 `deerflow.generation` 标签。
   - 当连接失败后，新工具调用不再借用失效客户端；下一次为同一 `(user_id, thread_id)` 执行 `acquire` 时，先核验运行时实例身份与端点，仅在确认原容器已退出/消失后才重建，旧客户端的迟到 `release` 不会误回收新代际容器。
   - 若验证结果不确定（例如 Docker daemon 不可达、Pod 处于过渡态、缺少 Service 但 Pod 仍存活），则返回可重试错误并保留远端资源，避免盲目重复创建。
   - 若已提交的 Bash/Shell 命令响应丢失或收到无法解析的 2xx 回执，AIO 将结果标记为未知并退役该会话，**绝不自动重试执行该命令**（防止非幂等副作用）。

2. **持久化隔离区（`{DEER_FLOW_HOME}/sandbox-quarantine`）**：
   - 当沙箱因隐式 Shell 状态不确定、会话创建异常或终止未确认而需要回收时，Gateway 会等待所有在途执行与上传句柄结束，并在回收前将容器 ID 或 Pod UID 写入持久化记录目录 **`{DEER_FLOW_HOME}/sandbox-quarantine`**。
   - 这些隔离区记录可跨越停止失败与 Gateway 重启。**共享同一 AIO 容器后端的多实例 Gateway 必须共享同一个 `DEER_FLOW_HOME`（以及共享所有权存储）**。
   - 在为被隔离的逻辑 `sandbox_id` 重建新实例前，Gateway 只有在后端**确认旧容器或旧 Pod 已彻底不存在**后，才在正常 teardown 围栏下注销旧记录（仅收到删除请求确认或健康检查失败不足以清除记录）；局部删除残留的容器、Pod、本地 proxy 与网络资源会在恢复阶段被独立核查并清理，而健康的新代际实例不受影响。

### 8.8.3 虚拟路径系统

Agent 在沙箱内看到的路径与宿主机物理路径解耦：

| Agent 视角（虚拟路径） | 宿主机视角（物理路径） |
|-----------------------|------------------------|
| `/mnt/user-data/workspace` | `{DEER_FLOW_HOME}/users/{user_id}/threads/{thread_id}/user-data/workspace` |
| `/mnt/user-data/uploads` | `{DEER_FLOW_HOME}/users/{user_id}/threads/{thread_id}/user-data/uploads` |
| `/mnt/user-data/outputs` | `{DEER_FLOW_HOME}/users/{user_id}/threads/{thread_id}/user-data/outputs` |
| `/mnt/acp-workspace` | `{DEER_FLOW_HOME}/users/{user_id}/threads/{thread_id}/acp-workspace` |
| `/mnt/skills` | 受管 Skill 投影目录（按 `public` / `custom` / `legacy` / `integrations` 隔离挂载） |

自定义宿主机目录可通过顶层 `sandbox.mounts` 声明（`host_path`、`container_path`、`read_only`），容器内路径末尾斜杠会自动规范化，且不允许覆盖上述保留虚拟前缀。

## 8.9 生产级沙箱：K8s Provisioner、共享所有权与容量策略

### 8.9.1 Kubernetes Provisioner 配置与架构

在 Kubernetes 环境中，仍使用 `AioSandboxProvider`，只需在 `sandbox:` **顶层**配置 `provisioner_url` 与 `provisioner_api_key` 即可切换为远程 Provisioner 模式（无需也不存在嵌套的 `sandbox.provisioner:` 块）：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                AioSandboxProvider (Kubernetes Provisioner)              │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                         │
│   Gateway ──(X-API-Key)──→ Provisioner Service ──→ K8s API ──→ Pod     │
│                                  │                             │        │
│                                  │                       ┌─────┴─────┐  │
│                                  │                       │  Sandbox  │  │
│                                  │                       │ Container │  │
│                                  │                       └───────────┘  │
│                                  ◄──────────── 释放 / 隔离区清理 ───────│
└─────────────────────────────────────────────────────────────────────────┘
```

```yaml
# config.yaml - Kubernetes Provisioner 模式
sandbox:
  use: deerflow.community.aio_sandbox:AioSandboxProvider
  image: enterprise-public-cn-beijing.cr.volces.com/vefaas-public/all-in-one-sandbox:1.11.0
  provisioner_url: http://provisioner:8002
  provisioner_api_key: $PROVISIONER_API_KEY
  idle_timeout: 600
  auto_restart: true
  # 若 Gateway 与沙箱 Pod 通过共享 PVC/NFS 挂载同一线程目录，可显式设为 true
  # thread_data_mounts: true
```

模式判定与鉴权规则：
- `provisioner_url` 为非空字符串时即进入 Provisioner 模式（Docker Compose 也不会再挂载宿主机 Docker socket）；为空、`null` 或省略时进入本地容器模式。
- `provisioner_api_key` 会以 `X-API-Key` 请求头发送，必须与 Provisioner 容器上的 `PROVISIONER_API_KEY` 一致（双方比较前会自动去除首尾空白，便于挂载带换行符的 Kubernetes Secret）；未配置或不匹配时 Provisioner 会拒绝所有 `/api/*` 请求。

### 8.9.2 K8s Pod 默认资源与安全加固

Provisioner 创建的每个沙箱 Pod 在 Helm 中可通过 `provisioner.sandboxResources`（独立部署时通过环境变量）配置资源配额，启动时会校验所有值为非负 Kubernetes 数量且 `request <= limit`：

| 资源项 | Request 环境变量 | 默认 Request | Limit 环境变量 | 默认 Limit |
|--------|------------------|--------------|----------------|------------|
| `cpu` | `SANDBOX_CPU_REQUEST` | `100m` | `SANDBOX_CPU_LIMIT` | `1000m` |
| `memory` | `SANDBOX_MEMORY_REQUEST` | `256Mi` | `SANDBOX_MEMORY_LIMIT` | `1Gi` |
| `ephemeral-storage` | `SANDBOX_EPHEMERAL_STORAGE_REQUEST` | `500Mi` | `SANDBOX_EPHEMERAL_STORAGE_LIMIT` | `500Mi` |

同时，Provisioner 默认对每个新建沙箱 Pod 施加以下安全加固：

- **身份与服务发现隔离**：`automountServiceAccountToken: false`（不挂载 ServiceAccount Token）且 `enableServiceLinks: false`（不注入同命名空间 Service 环境变量，仅保留集群默认 `kubernetes` Service 链接）。
- **权限提升与最小能力集**：容器设置 `allowPrivilegeEscalation: false`，丢弃全部 Linux Capabilities，仅保留 **5 项兼容性白名单**：`CHOWN`、`FOWNER`、`SETUID`、`SETGID`、`DAC_OVERRIDE`（分别满足 AIO 镜像启动权限切换、`chmod /run/user/1000` 以及 nginx 主进程日志写入，与本地 Docker 加固后端一致）。
- **低端口非特权绑定**：因已移除 `NET_BIND_SERVICE`，当配置端口小于 1024 时，Provisioner 自动在 Pod 上设置安全 sysctl **`net.ipv4.ip_unprivileged_port_start=0`**（需 Kubernetes 1.22+ 且内核支持 Linux 4.11+）；端口 `>= 1024` 时不附加该 sysctl。
- **安全边界效果**：沙箱内代码无法创建原始套接字/抓包（`AF_PACKET`/`SOCK_RAW`）、无法创建设备节点，也无法通过 `sudo` 等 setuid 程序提权（不设置 `seccompProfile`，因此 Pod Security Admission `restricted` 命名空间会拒绝该 Pod）。

### 8.9.3 多实例 Redis / Redis Cluster 共享所有权（`SandboxOwnershipConfig`）

当多个 Gateway Worker 共享同一个 AIO 容器后端或 E2B 账号时，各实例的内存热池相互不可见。若无共享所有权，一个实例的启动对账（reconciliation）可能误认并空闲销毁另一个实例正在使用的活沙箱。

`SandboxOwnershipConfig`（`backend/packages/harness/deerflow/config/sandbox_config.py`）提供基于租约的跨实例所有权协调：

```yaml
# config.yaml - 多实例 Redis Cluster 共享所有权
sandbox:
  use: deerflow.community.aio_sandbox:AioSandboxProvider
  ownership:
    type: redis                           # memory（单实例默认）| redis（多实例必需）
    redis_mode: cluster                   # standalone（默认）| cluster（仅启动期生效）
    redis_url: $DEER_FLOW_SANDBOX_OWNERSHIP_REDIS_URL
    redis_cluster_nodes:                  # 可选额外发现种子节点，支持 host:port 或 [IPv6]:port
      - redis-1:6379
      - redis-2:6379
    renewal_interval_seconds: 30.0        # 租约续期周期（独立于 idle_timeout）
    ttl_multiplier: 4.0                   # 租约 TTL = 周期 × 倍数（最小 2，默认 4 容忍 3 次续期抖动）
    key_prefix: "deerflow:sandbox:owner"  # 所有 Gateway 必须保持一致
```

核心运行机制与约束：
- **环境变量回退链**：省略 `redis_url` 时依次读取 `DEER_FLOW_SANDBOX_OWNERSHIP_REDIS_URL` → `DEER_FLOW_STREAM_BRIDGE_REDIS_URL` → `REDIS_URL`（Standalone 默认回退至 `redis://localhost:6379/0`，而 Cluster 模式**必须**提供显式种子 URL 且仅支持 database `0`）。
- **Cluster 启动期强校验**：`redis_mode: cluster` 下，Gateway 在接收流量前会在工作线程提前初始化 Provider 并执行槽位发现，发现失败直接启动失败；租约读取走主节点，所有权状态迁移在键所属主节点上原子执行。
- **拓扑变更需重启**：`redis_mode` 与 `redis_cluster_nodes` 均为 startup-only，修改后需重启 Gateway；`renewal_interval_seconds` 独立于 `idle_timeout`，即使 `idle_timeout: 0` 也会持续续期。

### 8.9.4 容量溢出策略：E2B 与 OpenSandbox

当并发沙箱数达到 `replicas` 上限时，DeerFlow 通过顶层 `overflow_policy`、`acquire_timeout` 与 `burst_limit` 控制背压行为：

| Provider | 默认 `overflow_policy` | `wait` | `reject` | `burst` | 计费/配额作用域 |
|----------|------------------------|--------|----------|---------|-----------------|
| **`E2BSandboxProvider`** | `wait` | 等待最多 `acquire_timeout` 秒（默认 30s），超时返回结构化错误，不自动重试 | 尝试驱逐 1 个空闲热 VM，仍满则立即拒绝 | 允许额外创建最多 `burst_limit` 个突发 VM | 内存所有权为单进程；Redis 所有权下通过共享 Capacity Hash 强制**全部署硬上限** |
| **`OpenSandboxProvider`** | `wait`（保留软上限） | 保持历史软上限行为 | 将 `replicas` 变为**进程级硬上限**（覆盖活跃、热池与在途创建），满载抛出 `SandboxCapacityExceededError`（附带 30s 重试提示） | 不支持（仅 E2B 生效；记录警告并回退软上限） | 进程内局部配额（适用于单 Gateway 进程配合 K8s ResourceQuota） |

```yaml
# config.yaml - E2B 突发容量 + Redis 跨实例共享配额示例
sandbox:
  use: deerflow.community.e2b_sandbox:E2BSandboxProvider
  replicas: 10
  overflow_policy: burst       # wait | reject | burst
  acquire_timeout: 30          # wait 策略最大等待秒数
  burst_limit: 5               # burst 策略额外允许的 VM 数
  ownership:
    type: redis
    redis_url: $DEER_FLOW_SANDBOX_OWNERSHIP_REDIS_URL
    key_prefix: "deerflow:sandbox:owner"
```

> **💡 运维提示**：在 E2B + Redis 模式下，同一部署的所有 Gateway 必须使用相同的 `key_prefix` 与有效上限（配置不一致的 Worker 会 fail-closed）；调整上限时需先停止该部署的 Gateway、删除 Redis 中的容量 Hash 后再重启。

## 8.10 Sandbox Tools

沙箱提供一组内置工具供 Agent 使用：

### 8.10.1 bash 工具

```python
async def bash_tool(command: str) -> str:
    """
    执行 Bash 命令
    """
    result = await sandbox.execute_command(
        command=command,
        timeout=300  # 5分钟超时
    )
    
    if result.exit_code != 0:
        raise ToolExecutionError(
            f"Command failed: {result.stderr}"
        )
    
    return result.stdout
```

### 8.10.2 文件操作工具

```python
async def read_file_tool(
    path: str,
    start_line: Optional[int] = None,
    end_line: Optional[int] = None
) -> str:
    """
    读取文件
    """
    content = await sandbox.read_file(path)
    
    lines = content.split("\n")
    if start_line is not None:
        lines = lines[start_line-1:]
    if end_line is not None:
        lines = lines[:end_line]
    
    return "\n".join(lines)


async def write_file_tool(
    path: str,
    content: str,
    append: bool = False
) -> str:
    """
    写入文件
    """
    await sandbox.write_file(path, content, append=append)
    return f"File written: {path}"


async def ls_tool(path: str, max_depth: int = 2) -> str:
    """
    列出目录
    """
    entries = await sandbox.list_dir(path, max_depth=max_depth)
    
    # 格式化为树形结构
    return format_as_tree(entries)
```

## 8.11 Sandbox 中间件集成

```python
class SandboxMiddleware:
    """
    Sandbox 生命周期中间件
    """
    
    async def before_node(
        self,
        state: ThreadState,
        node_name: str
    ):
        """
        在节点执行前获取沙箱
        """
        if state.get("sandbox") is None:
            provider = get_sandbox_provider()
            sandbox = await provider.acquire()
            
            state["sandbox"] = {
                "id": sandbox.id,
                "type": sandbox.type,
                "provider": provider
            }
    
    async def after_node(
        self,
        state: ThreadState,
        node_name: str
    ):
        """
        在节点执行后处理沙箱
        """
        # 如果是结束，释放沙箱
        if node_name == END:
            sandbox_info = state.get("sandbox")
            if sandbox_info:
                provider = sandbox_info["provider"]
                sandbox = await provider.get(sandbox_info["id"])
                if sandbox:
                    await provider.release(sandbox)
```

## 8.12 Sandbox 审计中间件

### 8.12.1 SandboxAuditMiddleware 实现

```python
# packages/harness/deerflow/agents/middlewares/sandbox_audit_middleware.py

"""SandboxAuditMiddleware - bash command security auditing."""

import json
import logging
import re
import shlex
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import override

from langchain.agents.middleware import AgentMiddleware
from langchain_core.messages import ToolMessage
from langgraph.prebuilt.tool_node import ToolCallRequest
from langgraph.types import Command

from deerflow.agents.thread_state import ThreadState

logger = logging.getLogger(__name__)
```

### 8.12.2 审计事件类型

SandboxAuditMiddleware 拦截并审计所有 `bash` 工具调用：

```
┌─────────────────────────────────────────────────────────────────┐
│                     审计事件类型                                  │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  Tool Call Request                                               │
│       │                                                          │
│       ▼                                                          │
│  wrap_tool_call() / awrap_tool_call()                            │
│       │                                                          │
│       ├── 非 bash 工具 ──→ 直接执行，跳过审计                    │
│       │                                                          │
│       └── bash 工具                                              │
│               │                                                  │
│               ▼                                                  │
│           _pre_process()                                         │
│               │                                                  │
│               ├── 输入验证 ──→ 空命令/过长/空字节检测            │
│               │                                                  │
│               ├── 命令分类 ──→ block / warn / pass               │
│               │                                                  │
│               └── 审计日志 ──→ JSON 格式结构化日志               │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

### 8.12.3 三级分类：block/warn/pass

**命令分类规则：**

```python
# 高风险模式 —— 直接阻断
_HIGH_RISK_PATTERNS: list[re.Pattern[str]] = [
    # 递归删除根目录或系统目录
    re.compile(r"rm\s+-[^\s]*r[^\s]*\s+(/\*?|~/?\*?|/home\b|/root\b)\s*$"),
    # 磁盘格式化
    re.compile(r"dd\s+if="),
    re.compile(r"mkfs"),
    # 读取敏感文件
    re.compile(r"cat\s+/etc/shadow"),
    # 写入系统配置
    re.compile(r">+\s*/etc/"),
    # pipe to sh/bash
    re.compile(r"\|\s*(ba)?sh\b"),
    # 命令替换执行
    re.compile(r"[`$]\(?\s*(curl|wget|bash|sh|python|ruby|perl|base64)"),
    # base64 解码后执行
    re.compile(r"base64\s+.*-d.*\|"),
    # 覆盖系统二进制文件
    re.compile(r">+\s*(/usr/bin/|/bin/|/sbin/)"),
    # 覆盖 shell 启动文件
    re.compile(r">+\s*~/?\.(bashrc|profile|zshrc|bash_profile)"),
    # 读取进程环境变量
    re.compile(r"/proc/[^/]+/environ"),
    # 动态链接器劫持
    re.compile(r"\b(LD_PRELOAD|LD_LIBRARY_PATH)\s*="),
    # bash 内置网络
    re.compile(r"/dev/tcp/"),
    # fork bomb
    re.compile(r"\S+\(\)\s*\{[^}]*\|\s*\S+\s*&"),
    re.compile(r"while\s+true.*&\s*done"),
]

# 中风险模式 —— 警告但允许执行
_MEDIUM_RISK_PATTERNS: list[re.Pattern[str]] = [
    re.compile(r"chmod\s+777"),
    re.compile(r"pip3?\s+install"),
    re.compile(r"apt(-get)?\s+install"),
    re.compile(r"\b(sudo|su)\b"),
    re.compile(r"\bPATH\s*="),
]
```

**分类决策流程：**

```python
def _classify_command(command: str) -> str:
    """Return 'block', 'warn', or 'pass'.

    Strategy:
    1. First scan the *whole* raw command against high-risk patterns. This
       catches structural attacks like ``while true; do bash & done`` or
       ``:(){ :|:& };:`` that span multiple shell statements.
    2. Then split compound commands and classify each sub-command independently.
       The most severe verdict wins.
    """
    # Pass 1: whole-command high-risk scan
    normalized = " ".join(command.split())
    for pattern in _HIGH_RISK_PATTERNS:
        if pattern.search(normalized):
            return "block"

    # Pass 2: per-sub-command classification
    sub_commands = _split_compound_command(command)
    worst = "pass"
    for sub in sub_commands:
        verdict = _classify_single_command(sub)
        if verdict == "block":
            return "block"
        if verdict == "warn":
            worst = "warn"
    return worst
```

**分类结果处理：**

| 分类 | 处理方式 | 响应 |
|------|---------|------|
| **block** | 阻止执行 | 返回错误 ToolMessage，提示使用更安全的替代方案 |
| **warn** | 允许执行 | 在结果后追加警告信息，提醒 LLM 注意 |
| **pass** | 正常执行 | 无额外处理 |

### 8.12.4 审计日志格式

**结构化 JSON 日志：**

```python
def _write_audit(self, thread_id: str | None, command: str, verdict: str, *, truncate: bool = False) -> None:
    """Write audit log entry."""
    audited_command = command
    if truncate and len(command) > self._AUDIT_COMMAND_LIMIT:
        audited_command = f"{command[: self._AUDIT_COMMAND_LIMIT]}... ({len(command)} chars)"
    
    record = {
        "timestamp": datetime.now(UTC).isoformat(),
        "thread_id": thread_id or "unknown",
        "command": audited_command,
        "verdict": verdict,
    }
    logger.info("[SandboxAudit] %s", json.dumps(record, ensure_ascii=False))
```

**日志示例：**

```text
// 正常命令
{
  "timestamp": "2025-01-15T08:30:45.123456+00:00",
  "thread_id": "thread_abc123",
  "command": "ls -la /workspace",
  "verdict": "pass"
}

// 中风险命令
{
  "timestamp": "2025-01-15T08:31:12.654321+00:00",
  "thread_id": "thread_abc123",
  "command": "pip install requests",
  "verdict": "warn"
}

// 高风险命令（被阻断）
{
  "timestamp": "2025-01-15T08:32:01.987654+00:00",
  "thread_id": "thread_abc123",
  "command": "rm -rf /",
  "verdict": "block"
}
```

**输入验证与边界保护：**

```python
# 命令长度限制（防止 payload 注入）
_MAX_COMMAND_LENGTH = 10_000

def _validate_input(self, command: str) -> str | None:
    """Return None if command is acceptable, else a rejection reason."""
    if not command.strip():
        return "empty command"
    if len(command) > self._MAX_COMMAND_LENGTH:
        return "command too long"
    if "\x00" in command:
        return "null byte detected"
    return None
```

**错误响应构建：**

```python
def _build_block_message(self, request: ToolCallRequest, reason: str) -> ToolMessage:
    """Build error message for blocked commands."""
    tool_call_id = str(request.tool_call.get("id") or "missing_id")
    return ToolMessage(
        content=f"Command blocked: {reason}. Please use a safer alternative approach.",
        tool_call_id=tool_call_id,
        name="bash",
        status="error",
    )

def _append_warn_to_result(self, result: ToolMessage | Command, command: str) -> ToolMessage | Command:
    """Append warning note to tool result for medium-risk commands."""
    if not isinstance(result, ToolMessage):
        return result
    
    warning = f"\n\n⚠️ Warning: `{command}` is a medium-risk command that may modify the runtime environment."
    
    if isinstance(result.content, list):
        new_content = list(result.content) + [{"type": "text", "text": warning}]
    else:
        new_content = str(result.content) + warning
    
    return ToolMessage(
        content=new_content,
        tool_call_id=result.tool_call_id,
        name=result.name,
        status=result.status,
    )
```

### 8.12.5 中间件集成

```python
# 在 Agent 配置中添加审计中间件
from deerflow.agents.middlewares.sandbox_audit_middleware import SandboxAuditMiddleware

agent = create_react_agent(
    model=model,
    tools=tools,
    middlewares=[
        SandboxMiddleware(lazy_init=True),
        SandboxAuditMiddleware(),  # 添加审计中间件
    ],
)
```

审计中间件执行顺序：

```
┌─────────────────────────────────────────────────────────────────┐
│                   中间件执行顺序                                  │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│   1. SandboxMiddleware.before_agent()                           │
│       └── 获取/创建沙箱                                          │
│                                                                  │
│   2. Agent 推理                                                  │
│       └── 生成工具调用                                           │
│                                                                  │
│   3. SandboxAuditMiddleware.wrap_tool_call()                    │
│       ├── 输入验证                                               │
│       ├── 命令分类 (block/warn/pass)                            │
│       ├── 写入审计日志                                           │
│       └── 根据分类处理（阻断/警告/放行）                          │
│                                                                  │
│   4. 工具执行（如通过审计）                                       │
│                                                                  │
│   5. SandboxMiddleware.after_agent()                            │
│       └── 释放沙箱                                               │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```


## 8.13 安全与运维配置

### 8.13.1 输出截断与命令超时

`SandboxConfig` 通过顶层字段统一限制工具输出长度与命令截止时间，防止大输出撑爆上下文或长阻塞命令耗尽槽位：

```yaml
# config.yaml
sandbox:
  use: deerflow.community.aio_sandbox:AioSandboxProvider
  # 输出截断上限（字符数，设为 0 禁用截断）
  bash_output_max_chars: 20000       # 首尾保留（middle-truncation）
  read_file_output_max_chars: 50000  # 头部保留（head-truncation，按行分页）
  ls_output_max_chars: 20000         # 头部保留（head-truncation）
  # 单条命令超时截止时间（秒，默认 600）
  # AIO 1.9.3+（推荐 1.11.0）通过 hard_timeout 在服务端强制中止
  bash_command_timeout: 600
```

### 8.13.2 预热（Prewarm）与延迟初始化

- **Middleware 层**：`SandboxMiddleware(lazy_init=True)` 默认在首次需要沙箱的工具调用时才执行 `acquire()`；若需要提前就绪，可在代码中传入 `lazy_init=False`。
- **Provider 预热层**：对 `AioSandboxProvider` 与 `VeFaaSSandboxProvider`，可通过顶层 `prewarm: true`（默认 `false`）与 `prewarm_max_concurrent: 1` 在首次模型调用期间并行投机预热沙箱（其他 Provider 会忽略这两个字段）。

```yaml
# config.yaml
sandbox:
  use: deerflow.community.aio_sandbox:AioSandboxProvider
  prewarm: false
  prewarm_max_concurrent: 1
```

### 8.13.3 出站网络策略（`sandbox.network`）

本地管理的 Docker AIO 沙箱支持通过顶层 `sandbox.network`（`SandboxNetworkConfig`，需 Docker Engine 28+；Apple Container 与 Provisioner 模式不支持）控制出站流量。私网、回环、链路本地、多播及云元数据地址始终被拒绝：

```yaml
# config.yaml - AIO 出站网络白名单模式
sandbox:
  use: deerflow.community.aio_sandbox:AioSandboxProvider
  network:
    mode: allowlist                    # open（默认）| isolated（全断网）| allowlist
    allow_domains:
      - pypi.org
      - files.pythonhosted.org
      - registry.npmjs.org
      - github.com
    approval: prompt                   # deny | prompt（交互式临时放行）
    temporary_grant_ttl: 300           # 30–3600 秒
    proxy_image: ghcr.io/bytedance/deer-flow-sandbox-network-proxy:latest
```

### 8.13.4 Helm 中的 K8s 沙箱资源配额

Kubernetes Provisioner 模式下，沙箱 Pod 的 CPU、内存与临时存储配额在 Helm values（而非 `config.yaml`）中配置：

```yaml
# deploy/helm/deer-flow values.yaml
provisioner:
  sandboxResources:
    requests:
      cpu: "100m"
      memory: "256Mi"
      ephemeral-storage: "500Mi"
    limits:
      cpu: "2"
      memory: "4Gi"
      ephemeral-storage: "2Gi"
```

### 8.13.5 生产部署安全检查清单

```text
□ Provider 与安全边界
  □ 需执行 Bash 时已切换为隔离型 Provider（aio / e2b / opensandbox / vefaas 等）
  □ 已移除废弃的 sandbox.allow_host_bash 配置
  □ AIO 镜像已固定为受支持的 semver 版本（推荐 1.11.0，避免冻结的 :latest）

□ 多实例与生命周期
  □ 多 Worker 共享 AIO/E2B 时已配置 sandbox.ownership.type: redis
  □ 共享 AIO 容器的多实例 Gateway 已共享同一 DEER_FLOW_HOME（确保 sandbox-quarantine 持久化）
  □ E2B / OpenSandbox 已按配额规划 replicas 与 overflow_policy

□ 网络与资源限制
  □ 本地 Docker AIO 已按需启用 sandbox.network.mode（isolated 或 allowlist）
  □ K8s Provisioner 已配置 provisioner_api_key 且验证 Pod 安全加固与 sandboxResources
  □ bash_command_timeout 与输出截断上限已按业务设置

□ 审计与监控
  □ SandboxAuditMiddleware 已启用且结构化 JSON 审计日志已接入采集
```

## 8.14 本章小结

| 组件 | 说明 |
|------|------|
| **Provider Catalog (`sandbox/catalog.py`)** | 零 I/O、无 SDK 依赖的 8-Provider 元数据与预构造能力解析 |
| **Fail-Closed 门控 (`sandbox/security.py`)** | `is_host_bash_allowed()` 对缺失/未知/本地配置一律返回 `False`，`allow_host_bash` 已弃用并忽略 |
| **`LocalSandboxProvider`** | 仅提供按线程隔离的工作区文件工具，不执行宿主机 Shell |
| **`AioSandboxProvider`** | 支持 `auto_restart`、代际绑定崩溃恢复与 `{DEER_FLOW_HOME}/sandbox-quarantine` 持久化隔离区 |
| **K8s Provisioner** | 顶层 `provisioner_url` / `provisioner_api_key`，内置 5 项最小 Capabilities 与非特权端口 sysctl 加固 |
| **共享所有权 (`SandboxOwnershipConfig`)** | 支持 Standalone Redis 与 Redis Cluster 跨实例租约协调 |
| **容量溢出策略** | E2B 支持 `wait` / `reject` / `burst`（含 `burst_limit`）；OpenSandbox 支持默认软上限与 `reject` 硬上限 |
| **审计中间件 (`SandboxAuditMiddleware`)** | 三级分类（`block` / `warn` / `pass`）+ 结构化 JSON 审计日志 |

> **⚠️ 注意**：永远不要依赖本地宿主机进程作为安全边界，也不要关闭命令审计与输入校验——模型生成的代码可能因 Prompt 注入或幻觉包含危险指令。

---

**下一步**：阅读第九章，了解 DeerFlow 的可插拔 `MemoryManager` 架构、DeerMem v2 分片存储、SQLite FTS5 检索与 `memory.mode: tool` 工具驱动记忆。

