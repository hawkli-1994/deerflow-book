# 第九章 · Memory 记忆系统

> **本章目标**：
> 1. 掌握可插拔 `MemoryManager` 契约、`get_memory_manager()` 工厂与 5 个内置后端的选型与扩展规范。
> 2. 理解 DeerMem v2 的分片存储架构（`memory.json` 全局摘要 + `agents/{agent_name}/facts/` 分片 Markdown 事实）以及默认 SQLite FTS5/BM25 词法检索与可选 IDF 相关性排序。
> 3. 掌握 `memory.mode: tool` 工具驱动记忆、DeerMem 写入门控与治理管道，并清晰区分内置词法检索与外部企业向量 RAG 知识库。

DeerFlow 2.3 的 Memory 系统围绕**可插拔 `MemoryManager` 抽象**与默认本地后端 **DeerMem v2** 构建：

1. **后端可插拔**：核心代码只依赖 `MemoryManager` 契约，通过 `memory.manager_class` 在 `deermem`、`noop`、`openviking`、`mem0`、`honcho` 之间无侵入切换。
2. **摘要与事实分离（DeerMem v2）**：`storage_path` 为根目录；每个用户拥有一份 `memory.json` 保存全局用户画像与历史摘要，而每条事实以独立 Markdown 文件分片存储在 `agents/{agent_name}/facts/` 下（主 Agent 使用保留桶 `__default__`）。
3. **内置本地词法检索（非外部向量库）**：DeerMem 默认通过 `.retrieval/` 下的 SQLite FTS5/BM25 派生索引提供本地词法检索，并支持可选的 IDF 词法相关性排序；它**不是**基于 Embedding 的向量数据库或企业文档 RAG 平台。
4. **双运行模式**：支持被动后台提取注入（`memory.mode: middleware`）与模型主动调用工具读写（`memory.mode: tool`，暴露 5 个 LangChain 工具）。
5. **全链路治理**：内置确定性写入门控（Scope / Durability / Authority）、`hybrid-v1` 混合淘汰、近重复抑制、过期审查、事实合并以及按 Agent 粒度的 `memory_enabled: false` 退出开关。

## 9.1 设计目标

Memory 的目标是为 Agent 提供跨会话、按用户与 Agent 作用域严格隔离、可解释且可治理的长期背景记忆：

| 目标 | 实现方式 |
|------|----------|
| 后端解耦与可移植 | `MemoryManager` 三层契约 + `backends/{name}/` 自动发现 + `backend_config` 隔离私有参数 |
| 多用户与多 Agent 隔离 | 全局摘要归属 `users/{user_id}/memory.json`，事实按 `agents/{agent_name}/facts/` 分桶隔离 |
| 低延迟本地检索 | 默认 SQLite FTS5/BM25 派生索引（`.retrieval/`），可选 IDF 词法相关性排序 |
| 模型自主记忆操作 | `memory.mode: tool` 注册 5 个 LangChain 工具，启动期 fail-fast 校验 `search()` 能力 |
| 防止记忆膨胀与污染 | 确定性写入门控、`hybrid-v1` 容量淘汰、近重复抑制、过期审查、事实合并与上传事件剥离 |

## 9.2 模块结构与可插拔 `MemoryManager`

上游 `backend/packages/harness/deerflow/agents/memory/` 已重构为以 `manager.py` 为核心的插件式目录结构：

```text
backend/packages/harness/deerflow/agents/memory/
├── __init__.py                # 导出 MemoryManager、get_memory_manager 及边界异常
├── manager.py                 # MemoryManager 契约、get_memory_manager() 工厂、后端扫描器
├── tools.py                   # memory.mode: tool 的 5 个 LangChain @tool
├── judging.py                 # 宿主共享预筛（prescreen）与信号分类（signal_classification）
├── locale.py                  # 记忆提取语言偏好辅助
├── summarization_hook.py      # 上下文压缩前触发 manager.add_nowait() 紧急落盘
├── prescreen/                 # 提取前成本门控 Provider（如 TypeSafe）
├── signals/                   # 强化/纠错信号分类 Provider
└── backends/                  # 可插拔后端目录（文件夹名 == manager_class 短名）
    ├── README.md              # 后端接入规范与三层契约说明
    ├── deermem/               # 默认本地后端（DeerMem v2）
    ├── noop/                  # 空实现与自定义后端脚手架模板
    ├── openviking/            # OpenViking 远程会话记忆后端
    ├── mem0/                  # mem0 平台 / 自托管 API 后端
    └── honcho/                # Honcho HTTP 用户建模后端
```

Agent 运行时中间件入口保持在：

```text
backend/packages/harness/deerflow/agents/middlewares/memory_middleware.py
```

### 9.2.1 `MemoryManager` 三层契约与 `get_memory_manager()` 工厂

`MemoryManager`（`backend/packages/harness/deerflow/agents/memory/manager.py`）继承自 Pydantic `BaseModel`（其元类派生自 `ABCMeta`），兼顾字段校验与抽象方法强制约束。所有方法按职责分为三层：

| 层级 | 方法 | 默认行为与实现要求 |
|------|------|--------------------|
| **Tier 1（抽象必需）** | `add()`、`get_context()`、`from_config()` | `@abstractmethod`，每个后端**必须**实现，缺失将在实例化时抛出 `TypeError` |
| **Tier 2（管理操作）** | `add_nowait()`、`search()`、`get_memory()`、`clear_memory()`、`cancel_by_agent()`、`import_memory()`、`export_memory()`、`delete_memory()`、`shutdown_flush()` | `add_nowait()` 默认委托 `add()`；`shutdown_flush()` 默认返回 `True`；`cancel_by_agent()` 默认返回 `0`；其余默认抛出 `NotImplementedError`（Gateway 映射为 HTTP 501） |
| **Tier 3（可选钩子）** | `warm()`、`reload_memory()`、`create_fact()`、`delete_fact()`、`update_fact()`、`on_pre_compress()`、`on_turn_start()`、`refresh_judge()`、`close()` | `warm()` 默认返回 `None`；`create_fact` / `update_fact` / `delete_fact` / `reload_memory` 默认抛出 `NotImplementedError`；其余为空操作（no-op） |

工厂函数 `get_memory_manager()` 负责进程级单例初始化（带 `_manager_lock` 双检锁）：

1. 扫描 `backends/<name>/__init__.py` 中暴露的 `MANAGER_CLASS`（必须为 `MemoryManager` 子类），建立短名注册表。
2. 解析 `MemoryConfig.manager_class`：优先匹配已注册短名，其次支持点分导入路径（`pkg.mod:Cls` 或 `pkg.mod.Cls`）。**若解析失败直接抛出 `ValueError`（fail-fast）**，绝不静默回退到其他后端，避免把持久记忆写错位置。
3. 将 `storage_path` 注入 `backend_config` 副本，调用 `cls.from_config(backend_config, mode=cfg.mode, **host_hooks)` 完成装配（注入 `LangfuseMemoryCallbacks`、隐藏消息过滤器、默认 LLM 工厂等宿主钩子）。
4. 当 `memory.prescreen` 或 `memory.signal_classification` 热更新变化时，通过 `refresh_judge()` 局部重建判定器而无需重建整个后端实例。

### 9.2.2 `backends/{name}/` 接入规范与可移植黄金法则

新增自定义后端时，可直接复制 `backends/noop/` 为 `backends/<yourname>/`，仅需实现三个文件：

1. `backends/<yourname>/config.py`：解析 `backend_config` 字典（直接从中读取 `storage_path`）。
2. `backends/<yourname>/<yourname>_manager.py`：继承 `MemoryManager`，实现 `from_config`、`add`、`get_context` 并按需覆写 Tier 2/3 方法。
3. `backends/<yourname>/__init__.py`：导出 `MANAGER_CLASS = YourManager`。

> **⚠️ 可移植黄金法则**：后端目录内唯一允许的 `deerflow` 导入语句是 `from deerflow.agents.memory.manager import MemoryManager`。不要在后端内导入 DeerFlow 的路径辅助、配置单例或模型类；此外，`get_memory()` 等管理接口需返回兼容 `MemoryResponse`（`version` / `lastUpdated` / `user` / `history` / `facts`）的结构，以便 Gateway 与前端设置页正常渲染。

### 9.2.3 5 个内置后端对比

| 后端名 (`manager_class`) | 存储与架构 | 支持 `mode: tool` | 特点与适用场景 |
|--------------------------|------------|-------------------|----------------|
| **`deermem`**（默认） | 本地分片 Markdown + `memory.json` + SQLite FTS5 | 是（全量 5 工具） | 零外部依赖、完整写入门控/淘汰/合并治理、本地词法检索 |
| **`noop`** | 无持久化 | 否（未实现 `search`） | 空实现，用于测试或作为自定义后端开发模板 |
| **`openviking`** | 远程 OpenViking 服务（`langchain-openviking`） | 否（仅 `middleware`） | 支持单用户（`owner_user_id` + `api_key_env`）与 fail-closed 多用户/多租户隔离（`user_credentials` / `credential_provider` + `client_pool`） |
| **`mem0`** | 托管 mem0 Platform API 或自托管兼容服务 | 是（配合被动写入） | 默认强制 HTTPS，读失败策略遵循 `failure_policy.read`（`fail_open` / `fail_closed`） |
| **`honcho`** | 远程 Honcho v3 HTTP API | 是（搜索 + 被动写入） | 服务端派生用户画像（本地无 LLM 调用），按 `user_id` 隔离 Workspace；设置 `requires_passive_writes_in_tool_mode = True`，不支持 Fact CRUD |

## 9.3 DeerMem v2 存储架构（分片 Markdown + 目录根）

DeerMem v2 彻底废弃了单文件 JSON 存储与扁平 `storage_path: memory.json` 约定：

- **`storage_path` 是根目录**：`memory.backend_config.storage_path` 必须指向可写数据根目录（留空时由工厂自动注入 `runtime_home`，即 `{DEER_FLOW_HOME}`）。若指向已存在的 `.json` 文件会报错；旧版顶层 `storage_path: memory.json` 在配置迁移时会被丢弃并记录告警。
- **全局摘要与 Agent 事实物理分离**：

```text
{storage_path}/
├── .retrieval/                                   # 可重建的 SQLite FTS5/BM25 派生索引（支持 retrieval_index_path 覆盖）
└── users/
    └── {user_id}/
        ├── memory.json                           # 仅保存用户全局摘要（user + history + version/revision/lastUpdated）
        └── agents/
            ├── __default__/                      # 主 Agent（未指定 agent_name 时）的保留事实桶
            │   └── facts/
            │       └── {sha256(fact_id)[:2]}/
            │           └── {fact_id}.md          # 单条事实的规范 Markdown 文件
            └── {custom_agent_name}/              # 自定义 Agent 独立事实桶（名称规范化为小写）
                └── facts/
                    └── {sha256(fact_id)[:2]}/
                        └── {fact_id}.md
```

### 9.3.1 `memory.json` 用户全局摘要结构

`memory.json` 不再保存 `facts` 数组，仅保存跨项目/跨 Agent 共享的用户与历史摘要：

```json
{
  "version": "1.0",
  "revision": 12,
  "lastUpdated": "2026-06-21T00:00:00Z",
  "user": {
    "workContext": { "summary": "", "updatedAt": "" },
    "personalContext": { "summary": "", "updatedAt": "" },
    "topOfMind": { "summary": "", "updatedAt": "" },
    "cognitiveStyle": { "summary": "", "updatedAt": "" }
  },
  "history": {
    "recentMonths": { "summary": "", "updatedAt": "" },
    "earlierContext": { "summary": "", "updatedAt": "" },
    "longTermBackground": { "summary": "", "updatedAt": "" }
  }
}
```

### 9.3.2 分片 Markdown 事实与并发一致性

- **两级十六进制分片**：每条事实按 `SHA-256(fact_id)` 前两位十六进制字符分散到子目录，避免单目录文件过多导致文件系统退化。
- **增量原子写与乐观锁**：单条事实的增删改仅读取、记录日志（journal）、写入并重索引受影响文件；结合跨进程文件锁（`file_lock_timeout_seconds: 10`）与乐观版本号（`revision`），并发写入冲突在 `MemoryManager` 边界映射为 `MemoryConflictError`（Gateway 返回 HTTP 409），损坏数据映射为 `MemoryCorruptionError`（HTTP 500）。
- **容错读取选项**：将 `storage_class` 设为 `markdown` 可容忍手工编辑带 `memory-json` 代码围栏或 UTF-8 BOM 的摘要文件；无法解析的损坏摘要会自动隔离为 `memory.json.corrupt-<timestamp>`。
- **v1 → v2 迁移**：旧版内嵌在 `memory.json` 中的 facts 会在首次正常读取时自动迁移至 `__default__` 桶（并在写 v2 前保留 `{manifest_filename}.v1.bak` 备份）；运维也可在停服备份后主动执行幂等迁移脚本：

```bash
cd backend
PYTHONPATH=. python scripts/migrate_memory_markdown.py --all-users --dry-run
PYTHONPATH=. python scripts/migrate_memory_markdown.py --all-users
```

## 9.4 词法检索索引：SQLite FTS5/BM25 与可选 IDF 排序

> **📌 概念澄清**：DeerMem v2 **具备本地词法检索索引**，但**不是** Embedding 向量数据库。它使用 SQLite FTS5/BM25（以及可选的确定性 IDF 词法相关性）在本地零 API 成本地检索用户事实；企业文档/代码库语义检索仍应通过外部 RAG / MCP 服务接入。

### 9.4.1 默认 SQLite FTS5/BM25 适配器（`.retrieval/`）

- **默认启用**：`memory.backend_config.retrieval_adapter` 默认为 `fts5`（设为空字符串 `""` 可退回本地子串匹配）。
- **派生索引位置**：索引文件保存在 `{storage_path}/.retrieval/`（可通过 `retrieval_index_path` 指定独立路径），全部为可重建派生数据，损坏时自动重建，且仅扫描记忆桶的 `facts/` 目录，不会误索引沙箱工作区文件。
- **综合排序**：FTS5 搜索在应用 `top_k` 截断前，对所有命中事实综合计算 **BM25 + 时间衰减 + 置信度**得分，保证不同 `limit` 下排序一致。
- **中文分词增强**：安装可选依赖 `uv sync --extra memory-zh` 可启用 `jieba` 辅助中文子词检索。
- **多实例部署注意**：SQLite WAL 模式不支持网络文件系统（NFS/EFS）。当多个 Gateway 实例共享同一 `storage_path` 时，务必把 `retrieval_index_path` 指向**实例本地磁盘**（Helm Chart 已默认挂载 Pod 本地 `emptyDir`）；若开启 `deployment.multi_instance: true` 却将索引留在共享根目录下，启动时会记录告警。

### 9.4.2 可选 IDF 词法相关性排序（`retrieval_relevance_enabled`）

设置 `memory.backend_config.retrieval_relevance_enabled: true` 可开启基于**去重查询词项 IDF 覆盖率**的确定性相关性/置信度混合排序，并在 `get_context(query=...)` 中实现查询感知注入：

- **绕过 `retrieval_adapter`**：开启后搜索直接走 IDF 相关性打分（不再走 FTS5/BM25 或自定义适配器，但索引配置保持不变）。
- **可调参数**：`retrieval_relevance_weight` 控制相关性与置信度的混合权重；`retrieval_diversity_weight`（默认 `0`）开启近重复结果惩罚；单条查询/事实最多参与打分前 4096 字符与 128 个 token。

## 9.5 运行模式一：Middleware 模式（异步提取与注入）

当 `memory.mode: middleware`（默认）时，记忆写入由 `MemoryMiddleware.after_agent()` 被动触发：

```text
Agent 结束本轮对话
  │
  ▼
MemoryMiddleware.after_agent()
  ├── 检查 memory.enabled 与当前 Agent 的 memory_enabled
  ├── 过滤消息：仅保留用户输入与最终 assistant 回复（排除 tool calls 与隐藏消息）
  ├── 捕获有效 user_id / agent_name / thread_id / trace_id
  └── 调用 manager.add(...) 进入防抖队列
```

队列与生命周期保障：
1. **按会话/用户/Agent 独立防抖**：`debounce_seconds`（默认 `30` 秒）控制静默窗口，`max_wait_seconds`（默认 `300` 秒）限制从首条待处理更新起的最大推迟时间，其他会话的活动不会延长当前会话等待；`queue_max_depth`（默认 `1000`）限制积压深度，但纠错/强化信号更新始终准入。
2. **压缩前紧急落盘**：`SummarizationMiddleware` 截断历史前通过 `summarization_hook.py` 调用 `manager.add_nowait()`，确保被压缩掉的对话仍能被提取，且多次压缩快照按到达顺序独立保留。
3. **优雅停机排空**：Gateway 停机时调用 `manager.shutdown_flush(timeout=memory.shutdown_flush_timeout_seconds)`（默认 `30.0` 秒，需纳入 K8s `terminationGracePeriodSeconds` 预算），避免内存防抖队列中的近期对话在滚动发布时丢失。
4. **Prompt 注入**：在 `middleware` 模式下，`_get_memory_context()` 向 `<memory>` 块注入全局 `user`/`history` 摘要与当前 Agent 的高价值 facts（对 XML 特殊字符执行 HTML 转义，防止 `</memory>` 注入逃逸）；`guaranteed_categories`（默认 `["correction"]`）享有独立的 `guaranteed_token_budget`（默认 `500`）以防预算紧张时被挤掉。

## 9.6 运行模式二：`memory.mode: tool`（工具驱动记忆）

当配置 `memory.mode: tool` 时，DeerFlow 将记忆的检索与编辑权限直接交给模型，通过 `backend/packages/harness/deerflow/agents/memory/tools.py` 中的 `get_memory_tools()` 向 Agent 注册 **5 个 LangChain `@tool`**：

| 工具名 | 底层 `MemoryManager` 方法 | 功能与边界行为 |
|--------|---------------------------|----------------|
| **`memory_search`** | `manager.search(query, top_k=limit, user_id=..., agent_name=..., category=...)` | 按自然语言查询与可选 `category` 过滤检索当前用户/Agent 作用域下的事实，返回 `{"results": [...], "count": N}` |
| **`memory_get`** | `manager.get_memory(user_id=..., agent_name=...)` | 按精确 `fact_id` 读取单条已存事实；若后端不支持 `supports_agent_scoped_management` 或 ID 不存在则返回 JSON `error` |
| **`memory_add`** | `manager.create_fact(content, category=..., confidence=..., ...)` | 新增事实；自动执行规范化去重（重复返回 `Duplicate fact`），若因 `max_facts` 容量策略被立即淘汰则返回明确错误 |
| **`memory_update`** | `manager.update_fact(fact_id, content=..., category=..., confidence=...)` | 按 `fact_id` 局部更新指定字段，未传入字段保持不变 |
| **`memory_delete`** | `manager.delete_fact(fact_id, ...)` | 按 `fact_id` 删除不再准确或过时的事实 |

### 启动期 Fail-Fast `search()` 校验

`MemoryManager._check_invariants()` 在实例化阶段即执行两项严格不变量校验，避免错误配置运行到首次工具调用才崩溃或静默返回空结果：

1. **声明与实现一致**：类属性 `supports_search: ClassVar[bool]` 必须与是否覆写 `search()` 严格一致，否则直接抛出 `ValueError`。
2. **工具模式强校验**：当 `mode == "tool"` 且后端未覆写 `search()`（例如 `noop` 或 `openviking`）时，**在启动实例化阶段立即抛出 `ValueError`**。

### 工具模式下的注入与写入边界

- **防重复注入**：在 `tool` 模式下，自动注入的 `<memory>` 块**仅包含全局 `user` 与 `history` 摘要**；Agent 事实由模型按需调用 `memory_search` / `memory_get` 主动召回，避免上下文中重复出现同一批事实。
- **被动写入豁免**：大多数后端在 `tool` 模式下关闭 `MemoryMiddleware` 被动写入，由模型全权控制 CRUD；但依赖会话级提取的后端（如 `honcho`、`mem0`）通过声明 `requires_passive_writes_in_tool_mode = True` 保留被动写入，同时向外暴露 `memory_search`。

## 9.7 DeerMem 事实治理与单 Agent 退出机制

### 9.7.1 确定性写入门控（Write Gate）

在 `middleware` 模式下，DeerMem 的自动提取提示词会要求模型为每条候选事实输出 **scope（作用域）**、**durability（持久性）** 与 **authority（权威性）** 分类标签，再由确定性写入门控决定是否入库（无额外 LLM 调用，标签不落盘）：

- 用户记忆池仅接收**持久、描述性的用户级事实**；归属项目的持久事实路由至独立的项目记忆池；临时任务状态与一次性操作许可留在会话状态中。
- 用户全局摘要更新必须同时满足用户作用域与描述性权威；矛盾删除受作用域门控；依赖替换的删除仅在替换事实通过校验并落盘后才生效。
- **自定义提示词注意**：若通过 `memory.backend_config.prompts_dir` 覆盖了内置模板，必须同步补充这些分类字段——写入门控采用 **fail-closed**，未迁移的自定义模板会阻断所有提取写入（体现在 `rejected_by_scope_gate` 指标中）。

### 9.7.2 容量淘汰：`confidence` vs `fact_eviction_policy: hybrid-v1`

当单个作用域事实数达到 `max_facts`（默认 `100`）时，默认沿用纯置信度降序淘汰（`fact_eviction_policy: confidence`）。运维可显式切换为 **`fact_eviction_policy: hybrid-v1`**（无额外 LLM 调用，可随时回滚为 `confidence`）：

- **三维加权评分**：
  - 有界置信度：**65%**（`eviction_confidence_weight: 0.65`）
  - 显式确认新鲜度：**25%**（`eviction_confirmation_weight: 0.25`，半衰期 `eviction_confirmation_half_life_days: 90`；无 `lastConfirmedAt` 时回退至 `createdAt`，禁用词法/模型提案自动刷新）
  - 查询驱动访问热度：**10%**（`eviction_access_weight: 0.10`，半衰期 `eviction_access_half_life_days: 30`，独立衰减侧车记录，仅在 `memory_search` 实际命中返回时增加，不改写规范 Markdown）
- **尾部保留槽位**：在排序尾部为 `eviction_reserved_categories`（默认 `["correction"]`）保留最多 `10%` 且不超过 `10` 条的保护配额（`eviction_correction_reserved_fraction: 0.10`、`eviction_correction_reserved_max: 10`），其中 `correction` 享有优先权。
- **影子模式与审计**：支持 `fact_eviction_shadow_enabled: true` 在不改变实际淘汰结果的情况下并行评估差异，并记录仅含元数据的淘汰审计日志（`eviction_audit_max_entries: 200`，不复制事实正文）。

> **💡 端到端类别保护**：若希望除 `correction` 外的类别（如 `preference`）获得全链路保护，需同时在 `eviction_reserved_categories`、`staleness_protected_categories` 与 `guaranteed_categories` 三处保持一致。

### 9.7.3 近重复抑制、过期审查与事实合并

| 治理机制 | 核心配置项 | 行为说明 |
|----------|------------|----------|
| **近重复抑制** | `fact_dedup_enabled: false`（默认关闭）<br>`fact_dedup_similarity_threshold: 0.7`（0.5–1.0） | 本地确定性词/CJK 双字组启发式，仅在同用户、同 Agent、同类别内合并；保留原 ID/正文/创建时间并取最大置信度；保护显式纠错替换与待删除事实 |
| **过期审查** | `staleness_review_enabled: true`<br>`staleness_age_days: 90`<br>`staleness_protected_categories: [correction]` | 复用常规提取 LLM 调用（零额外请求），对超过有效期的旧事实决策 `KEEP` / `REMOVE` / `EXTEND` |
| **事实合并** | `consolidation_enabled: false`（默认关闭）<br>`consolidation_min_facts: 8` | 有损压缩：将同类别多条零散事实综合为一条并记录 `consolidatedFrom` 源 ID，复用同一次提取 LLM 调用 |
| **上传事件剥离** | 内置自动执行 | 清除“用户上传了某临时文件”类表述，避免后续会话引用已失效的会话级上传路径 |

### 9.7.4 宿主共享判定槽位：`prescreen` 与 `signal_classification`

`MemoryConfig` 提供两个默认关闭（`mode: "off"`）的宿主共享判定槽位：
- **`prescreen`**（`off | shadow | enforce`）：提取前成本门控，判断对话批次是否包含值得调用提取 LLM 的长期信息（异常或超时一律回退为正常提取；开启 `staleness_review_enabled` 或 `consolidation_enabled` 时不跳过批次）。
- **`signal_classification`**（`off | shadow | hints`）：识别批次中的正向强化与纠错信号作为提取提示，并可在 `prescreen.mode: enforce` 下否决误跳过（`combine: auto | always | never` 控制是否与 `prescreen` 合并请求）。

### 9.7.5 单 Agent 退出记忆（`memory_enabled: false`）

单个自定义 Agent 无需改动全局 `memory.enabled`，只需在其配置文件 `users/{user_id}/agents/{name}/config.yaml` 中添加：

```yaml
memory_enabled: false
```

关闭后，该 Agent 仍保留当前日期提醒，但 DeerFlow 不会向其注入记忆、不会触发被动或压缩驱动的记忆提取（含手动 `/compact`）、也不会挂载记忆工具；若对已有 Agent 关闭该开关，下一次模型调用前还会自动清理 checkpoint 中残留的历史记忆块。

## 9.8 配置参考与 `/memory/config` 响应结构

### 9.8.1 `config.yaml` 配置结构

`MemoryConfig`（`backend/packages/harness/deerflow/config/memory_config.py`）严格分离**宿主共享字段**（8 个顶层键）与**后端私有配置**（`backend_config`）：

```yaml
memory:
  # ── 宿主共享字段（MemoryConfig）──
  enabled: true
  mode: middleware                       # middleware（默认）| tool
  injection_enabled: true
  shutdown_flush_timeout_seconds: 30.0   # 优雅停机排空预算（1.0–300.0 秒）
  manager_class: deermem                 # deermem | noop | openviking | mem0 | honcho 或 pkg.mod:Cls
  prescreen:
    mode: "off"                          # off | shadow | enforce
  signal_classification:
    mode: "off"                          # off | shadow | hints
    combine: auto                        # auto | always | never

  # ── 后端私有字段（DeerMemConfig）──
  backend_config:
    storage_path: ""                     # 空值 = runtime_home；非空必须为目录路径（非 .json 文件）
    storage_class: file                  # file（默认）| markdown | 自定义 MemoryStorage 类路径
    manifest_filename: memory.json
    retrieval_adapter: fts5              # fts5（默认）| ""（禁用，回退子串匹配）
    retrieval_index_path: ""             # 空值 = {storage_path}/.retrieval；多实例应指向本地磁盘
    retrieval_relevance_enabled: false   # true 启用 IDF 词法相关性（绕过 retrieval_adapter）
    debounce_seconds: 30
    max_wait_seconds: 300
    queue_max_depth: 1000
    max_facts: 100
    fact_confidence_threshold: 0.7
    fact_eviction_policy: confidence     # confidence | hybrid-v1
    fact_eviction_shadow_enabled: false
    fact_dedup_enabled: false
    fact_dedup_similarity_threshold: 0.7
    max_injection_tokens: 2000
    token_counting: tiktoken             # tiktoken | char（离线环境推荐 char）
    guaranteed_categories:
      - correction
    guaranteed_token_budget: 500
    staleness_review_enabled: true
    staleness_age_days: 90
    staleness_protected_categories:
      - correction
    consolidation_enabled: false
```

> **⚠️ 升级兼容**：`load_memory_config_from_dict()` 会自动把旧版平铺在 `memory:` 顶层的 DeerMem 字段（如 `debounce_seconds`、`max_facts`、`model_name` 等）迁移至 `backend_config` 并输出告警；建议新部署直接按上述嵌套结构编写。

### 9.8.2 `GET /api/memory/config` 响应结构

Gateway 路由 `backend/app/gateway/routers/memory.py` 中的 `MemoryConfigResponse` 返回宿主共享字段与脱敏后的 `backend_config`（任何匹配敏感凭据命名规则的键，如 `api_key`、`token`、`password`，均自动掩码为 `"***"`）：

```json
{
  "enabled": true,
  "mode": "middleware",
  "injection_enabled": true,
  "shutdown_flush_timeout_seconds": 30.0,
  "manager_class": "deermem",
  "backend_config": {
    "storage_path": "",
    "retrieval_adapter": "fts5",
    "debounce_seconds": 30,
    "max_facts": 100,
    "fact_eviction_policy": "confidence",
    "model": {
      "provider": "openai",
      "model": "gpt-4o-mini",
      "api_key": "***"
    }
  }
}
```

## 9.9 API 与 SDK 操作

`DeerFlowClient` 与 Gateway HTTP API 统一通过 `MemoryManager` 契约操作记忆，支持按 Agent 作用域管理：

```python
# 默认操作 __default__ 桶；传入 agent_name 则操作对应自定义 Agent 桶
client = DeerFlowClient(agent_name="code-reviewer")

client.get_memory()
client.export_memory()
client.import_memory(data)        # 必须显式提供 facts 列表（facts: [] 表示清空该事实桶）
client.reload_memory()            # 强制从磁盘重新加载（手工编辑 Markdown 后需调用）
client.clear_memory()             # 指定 agent_name 仅清该 Agent 事实，保留全局摘要
client.create_memory_fact("内容", category="context", confidence=0.8)
client.update_memory_fact(fact_id, content="新内容")
client.delete_memory_fact(fact_id)
```

关键边界语义：
- **HTTP 501 / `NotImplementedError`**：当所选后端未实现对应 Tier 2/3 方法（如 `honcho` 的 Fact CRUD）或未声明 `supports_agent_scoped_management = True`（如 `noop` 搭配命名客户端）时，SDK 抛出 `NotImplementedError`，Gateway 返回 HTTP 501。
- **HTTP 409**：重复事实文本（经空白清理、换行归一化与 Unicode 大小写折叠后匹配）或乐观锁版本并发冲突均返回 HTTP 409。

## 9.10 企业扩展建议：内置 Memory vs 外部 RAG

尽管 DeerMem v2 已内置 SQLite FTS5/BM25 词法索引与可选 IDF 排序，它服务的仍是**个人/Agent 级结构化长期记忆**，而非海量企业文档的语义向量检索。推荐保持清晰分层：

| 层级 | 用途 | 推荐实现与接入方式 |
|------|------|--------------------|
| **DeerFlow Memory** | 用户偏好、纠错、长期画像、跨会话事实 | 内置 DeerMem v2（Markdown 分片 + FTS5）或可插拔 `openviking` / `mem0` / `honcho` |
| **企业知识库（RAG）** | 制度文档、FAQ、API 手册、代码库语义检索 | 外部向量库 / 图谱服务，通过带文档级权限过滤的 MCP Server 或自定义 Tool 接入 |
| **合规与审计日志** | 工具调用、审批记录、运行轨迹 | `SandboxAuditMiddleware`、run events 与外部只读审计存储 |

## 9.11 本章小结

| 组件 / 概念 | 核心职责 |
|-------------|----------|
| **`MemoryManager` + `get_memory_manager()`** | 三层可插拔后端契约、`backends/{name}/` 自动发现与 fail-fast 解析 |
| **5 个内置后端** | `deermem`（默认）、`noop`、`openviking`、`mem0`、`honcho` |
| **DeerMem v2 存储** | 目录型 `storage_path`、`memory.json` 全局摘要 + `agents/{agent_name}/facts/` 分片 Markdown |
| **本地词法检索** | 默认 `.retrieval/` SQLite FTS5/BM25 派生索引 + 可选 IDF 相关性排序（区别于外部向量 RAG） |
| **`memory.mode: tool`** | `memory_search`、`memory_get`、`memory_add`、`memory_update`、`memory_delete` + 启动期 `search()` 校验 |
| **治理与退出机制** | 确定性写入门控、`hybrid-v1` 混合淘汰、近重复抑制、过期审查、事实合并与单 Agent `memory_enabled: false` |
| **宿主共享配置** | `enabled`、`mode`、`injection_enabled`、`shutdown_flush_timeout_seconds`、`manager_class`、`backend_config`、`prescreen`、`signal_classification` |
