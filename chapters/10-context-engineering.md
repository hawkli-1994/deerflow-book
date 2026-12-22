# 第十章 · Context Engineering 上下文工程

> **本章目标**：
> 1. 掌握 DeerFlow 2.3.0-dev 的自动摘要配置（`SummarizationConfig`、`ContextSize`）与手动 `/compact` 机制
> 2. 理解 `ThreadState` 中真实的上下文与连续性状态通道
> 3. 掌握 Composer Context Ring（`ContextUsageMiddleware`）、Task Continuity、Session Goals（`/goal`）与带密钥 PII 脱敏（`pii_redaction`）
> 4. 理解 DeerFlow 内置的提供商无关知识检索子系统（`deerflow/knowledge/`）及其与第九章 JSON Memory 的边界

## 10.1 为什么 Context Engineering 重要

大语言模型的推理质量与成本高度受限于 **Context Window（上下文窗口）**。在长周期 Agent 任务中，系统提示词、工具 Schema、已加载技能正文、长期记忆、多轮对话与冗长的工具返回会迅速占满窗口：

```text
┌────────────────────────────────────────────────────────────────┐
│                  Single Model Request Context                  │
├────────────────────────────────────────────────────────────────┤
│  1. System Prompt & Date / Runtime Instructions                │
│  2. Built-in & MCP Tool Schemas                                │
│  3. Loaded Skill Bodies (skill_context)                        │
│  4. Memory & Durable Task State (goal / task_notes / summary)  │
│  5. Conversation Messages & Tool Results                       │
│  6. Remaining Window Budget for Model Output                   │
└────────────────────────────────────────────────────────────────┘
```

DeerFlow 的 Context Engineering 围绕四个工程问题展开：
1. **如何可观测地衡量上下文占用**：让用户和开发者看清每一类来源（提示词、工具、技能、记忆、对话与工具结果）到底消耗了多少 Token。
2. **如何安全地压缩历史上下文**：在不丢失用户需求、审批条件与近期关键结果的前提下，对早期对话进行分块摘要，并保留对原始证据的按需召回能力。
3. **如何在跨轮次与压缩后维持任务连续性**：通过持久状态通道、工作笔记与线程级目标（`/goal`）防止 Agent 在长任务中偏航。
4. **如何接入私有文档与图谱知识并保护敏感信息**：通过内置知识检索子系统提供可点击引用，通过带密钥 PII 脱敏保护模型边界隐私。

## 10.2 自动上下文压缩：`SummarizationConfig` 与 `ContextSize`

DeerFlow 在中间件链中通过 `DeerFlowSummarizationMiddleware`（由 `create_summarization_middleware()` 构建）执行自动上下文压缩，其权威配置模型定义在 `backend/packages/harness/deerflow/config/summarization_config.py`。

### 10.2.1 `ContextSize` 与 `SummarizationConfig` Schema

```python
from typing import Literal
from pydantic import BaseModel, Field

ContextSizeType = Literal["fraction", "tokens", "messages"]
DEFAULT_SKILL_FILE_READ_TOOL_NAMES: tuple[str, ...] = ("read_file", "read", "view", "cat")
DEFAULT_KEEP: tuple[ContextSizeType, int] = ("messages", 20)

class ContextSize(BaseModel):
    """Context size specification for trigger or keep parameters."""

    type: ContextSizeType   # "fraction" | "tokens" | "messages"
    value: int | float      # fraction 必须在 (0, 1]；messages 必须为正整数；tokens 必须为正数

class SummarizationConfig(BaseModel):
    """Configuration for automatic conversation summarization."""

    enabled: bool = Field(default=False)
    model_name: str | None = Field(default=None)
    trigger: ContextSize | list[ContextSize] | None = Field(default=None)
    keep: ContextSize = Field(
        default_factory=lambda: ContextSize(type="messages", value=20)
    )
    trim_tokens_to_summarize: int | None = Field(default=4000, ge=1)
    summary_prompt: str | None = Field(default=None)
    skill_file_read_tool_names: list[str] = Field(
        default_factory=lambda: list(DEFAULT_SKILL_FILE_READ_TOOL_NAMES)
    )
```

对应的 `config.yaml` 顶层配置示例：

```yaml
summarization:
  enabled: true
  model_name: null                       # null 表示使用当前运行实际执行的模型；也可指定专用摘要模型（失败时自动回退到当前运行模型）
  trigger:                               # 支持单个 ContextSize 或列表，命中任意条件即触发
    - type: fraction
      value: 0.8                         # 达到模型最大输入窗口的 80%（必须写成 0.8，不能写成 80）
    - type: messages
      value: 50                          # 或消息总数达到 50 条
  keep:
    type: messages
    value: 20                            # 压缩后保留最近 20 条消息（也支持 tokens 或 fraction）
  trim_tokens_to_summarize: 4000         # 单步摘要原始文本预算，默认 4000；设为 null 则不裁剪
  summary_prompt: null                   # null 使用 DeerFlow 内置摘要提示词，保留活跃用户需求与审批条件
  skill_file_read_tool_names:            # 被识别为技能文件读取的工具名，用于持久化到 skill_context 通道
    - read_file
    - read
    - view
    - cat
```

### 10.2.2 分块摘要、失败回退与安全边界

根据上游 `docs/guide/context.md` 与摘要中间件实现，自动与手动压缩遵循以下确定性规则：
- **按时间顺序分块处理**：压缩会按时间先后将待压缩历史分块处理，单次传递最多 **64 个分块**；`trim_tokens_to_summarize` 限制每一步的原始输入预算，且生成的承接摘要最多占用一半预算，为原始消息留出空间。
- **保留原始历史与冷却保护**：若摘要调用失败或超过 64 块上限，原有消息历史保持不变，不会静默截断原始记录；触及上限后，对同一线程/历史窗口与策略会启动 5 分钟的进程级冷却（扩大预算或缩小窗口可立即重试）。
- **摘要复用缓存**：当相同的渲染摘要提示词与候选模型再次出现且主模型上次返回相同结果时，DeerFlow 会复用已有摘要以降低开销（回退模型的响应不写入复用缓存，避免掩盖主模型恢复）。
- **Todo 提醒与安全边界**：压缩会自动将系统渲染的 `todo_reminder` 排除在摘要输入与保留上下文之外，而当前待办列表本身保留在 `ThreadState.todos` 中。对于代码审查、法律文本等逐字敏感场景，仍应结合后文的 `history_read` 或文件读取工具核对原文，避免仅依赖摘要。

## 10.3 `ThreadState` 中的真实上下文与连续性通道

在 `backend/packages/harness/deerflow/agents/thread_state.py` 中，`ThreadState`（继承自 LangChain `AgentState`）通过多个专用通道管理线程级上下文与跨轮次连续性，而非将所有上下文塞进扁平字符串：

```python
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

各上下文与连续性通道职责如下：

| 通道名 | 类型与合并策略 | 职责说明 |
| --- | --- | --- |
| `goal` | `GoalState \| None` (`merge_goal`) | 线程级活跃目标（通过 `/goal` 设置），压缩后依然对每次模型调用可见 |
| `goal_outcome` | `GoalOutcomeState \| None` | 目标满足后的完成记录，保留至下一次目标变更 |
| `viewed_images` | `dict[str, ViewedImageData]` (`merge_viewed_images`) | 已查看图像的元数据（不含 base64 正文），每次请求最多包含 4 张近期图像与 28 MiB 载荷 |
| `skill_context` | `list[SkillEntry]` (`merge_skill_context`) | 已加载技能的持久上下文记录，避免压缩后丢失技能指令 |
| `tool_artifacts` | `list[ArtifactEntry]` (`merge_tool_artifacts`) | 外部化工具产物句柄表（按 `handle` 去重，绝对上限 1000 条） |
| `task_notes` | `dict \| None` (`TaskNotesChannel`) | 当前任务的工作笔记（最多保留 8 条，单条正文上限 750 字符） |
| `task_history` | `dict \| None` | 归档后的历史检索索引，供 `history_search` / `history_read` 召回 |
| `summary_text` | `str \| None` | 最新压缩生成的摘要文本 |
| `durable_context_snapshot` | `dict \| None` | 冻结的持久上下文视图，重放时按当前 PII 策略处理以稳定 Prompt 前缀缓存 |
| `background_tasks` | `list[BackgroundTaskState]` | 关联到当前线程的后台任务状态列表 |
| `imported_history` | `str \| None` | 服务端持有的导入历史通道 |

## 10.4 Composer Context Ring 与 `ContextUsageMiddleware`

仅统计检查点中的对话消息无法反映真实上下文占用——静态系统提示词、内置与 MCP 工具 Schema、已加载技能正文以及中间件注入内容在消息列表中都是不可见的。DeerFlow 通过 `ContextUsageMiddleware`（位于 `backend/packages/harness/deerflow/agents/middlewares/context_usage_middleware.py`）在模型调用边界捕获分来源近似 Token 构成，并由 Gateway 通过 `GET /api/threads/{id}/token-usage` 提供给前端 **Composer Context Ring**。

### 10.4.1 `ContextUsageSnapshot` 分桶模型

`ContextUsageMiddleware` 是**只读**中间件，绝不改写模型请求，仅在 `wrap_model_call` 中将一次请求的近似 Token 分布写入响应末条 `AIMessage.additional_kwargs["deerflow_context_usage"]`（之所以挂载在 `wrap_model_call` 而非 `after_model`，是为了避免 LangChain 额外注册图节点并多发一次 `values` SSE 事件）：

```python
CONTEXT_USAGE_KEY = "deerflow_context_usage"

@dataclass(frozen=True)
class ContextUsageSnapshot:
    """Approximate token counts per context source for one model request."""

    system_prompt_tokens: int = 0
    builtin_tools_tokens: int = 0
    mcp_tools_tokens: int = 0
    skill_body_tokens: int = 0
    memory_tokens: int = 0
    task_state_tokens: int = 0
    other_injection_tokens: int = 0
    conversation_tokens: int = 0
    tool_result_tokens: int = 0
    model_name: str | None = None
    context_window: int | None = None
    captured_at: str = ""
```

关键实现细节：
- **中间件顺序约束**：`ContextUsageMiddleware` 必须运行在上下文注入中间件内部（以便读取 `ContentKind.SKILL_BODY`、`ContentKind.MEMORY`、`ContentKind.DURABLE_CONTEXT`、`ContentKind.MIDDLEWARE_INJECTION` 等来源标记），同时运行在 `SystemMessageCoalescingMiddleware` 外部（合并 `SystemMessage` 之后会抹除各段来源归属）。
- **与顶部仪表盘的区别**：聊天顶部的上下文仪表盘仅估算最新检查点的消息 Token；顶部 Token 徽章统计整条线程所有运行的累计花费；而 Composer Context Ring 反映**最近一次完整模型请求的真实构成**（当 `token_usage.enabled` 开启时显示）。三者回答不同问题，因此数值不要求相等。
- **压缩后自动失效**：手动或自动压缩完成后，会通过 `strip_context_usage_stamps()` 清除保留消息上的旧快照，防止接口继续汇报压缩前的旧占用；待下一次模型调用后再生成新快照。

## 10.5 手动上下文压缩（`/compact`）与多 Worker 冲突保护

用户可在 Web UI 输入框直接发送 `/compact` 手动触发当前线程的历史压缩：

- **界面可见性不变**：Web UI 会继续完整展示历史聊天记录，但后续模型调用仅发送压缩摘要加上保留的近期消息。
- **多 Worker HTTP 409 冲突保护**：当线程存在正在执行的 Run（包括由其他 Gateway Worker 持有的 Run）、执行处于待处理状态，或检查点暂不可用从而无法确认线程空闲时，手动 `/compact` 会返回 **HTTP 409** 冲突并拒绝写入。
- **租约丢失安全中止**：若多 Worker 并发预留期间发生租约丢失，DeerFlow 会在替代 Run 继续之前先取消检查点写入器，清理完成后返回可重试的冲突错误，避免检查点分叉。线程标题编辑也走同一状态写入串行边界。

## 10.6 Task Continuity：工作笔记与压缩历史召回

为了解决「摘要必然丢失局部细节」的痛点，DeerFlow 提供了可选的 **Task Continuity** 能力（配置类 `TaskContinuityConfig`，位于 `backend/packages/harness/deerflow/config/task_continuity_config.py`）：

```yaml
task_continuity:
  enabled: true
  max_batches: 32             # 最多保留的历史归档批次数（1-64）
  max_records_per_batch: 256  # 每批次最多记录数（1-1024）
  max_record_chars: 16000     # 单条归档记录最大字符数（1000-64000）
```

启用 `task_continuity.enabled: true` 后，Agent 获得两项互补能力：

1. **当前任务工作笔记（`task_notes`）**：
   - 每个任务最多维护 **8 条**结构化笔记（单条正文不超过 750 字符，最多引用 4 个来源 ID）；
   - 并行新增超出剩余槽位时会返回 `note_capacity` 并保留已有笔记，且对已有键的替换或删除不受容量限制；
   - 笔记随 `ThreadState.task_notes` 持久存活，压缩历史消息不会擦除工作笔记。
2. **压缩历史检索与原文回读（`history_search` / `history_read`）**：
   - `history_search` 可同时检索当前任务的活跃消息与已压缩归档历史，支持可选的 `role` 过滤（`user`、`assistant`、`tool`）与 `order="latest"`（例如 `history_search(query="retention", role="user", order="latest")` 优先找回用户最近一次纠偏）。
   - 每次最多返回 8 个不同来源，每条摘录最长 600 字符，并附带基于零偏移的半开字符区间 `excerpt_start` / `excerpt_end`；若无法完整定位匹配片段，则回退到来源开头并标记 `excerpt_match=false`。
   - Agent 可将 `excerpt_start` 作为 `offset` 传入 `history_read` 精确核对原始来源内容（注意：历史用户消息仅作为事实依据，不授予当前运行的权限）。

## 10.7 Session Goals（`/goal`）与带密钥 PII 脱敏

### 10.7.1 Session Goals（`/goal`）

通过 `/goal <completion condition>` 可以为当前线程绑定一个持久的完成条件。目标保存在 `ThreadState.goal` 中，在每次模型调用时持续注入，即使原始设定消息已被上下文压缩移除，Agent 仍会围绕该目标推进。

支持的命令：

```text
/goal finish the implementation and make all tests pass
/goal              # 查看当前活跃目标及状态
/goal clear        # 清除当前目标
/goal from-chat    # 仅 IM 渠道：根据当前对话上下文自动提炼并启动目标
```

评估器与隐藏续接机制（参见 `docs/guide/context.md`）：
- **非思考评估模型与类型化阻塞原因**：每次 Gateway 托管的 Run 结束后，DeerFlow 使用非思考评估模型结合可见对话与工具结果评估目标是否达成，必须返回明确的**类型化阻塞原因（typed blocker）**与可见证据：
  - `missing_evidence`（缺少可核验证据）
  - `needs_user_input`（需要用户补充缺失或歧义信息）
  - `run_failed`（运行失败）
  - `external_wait`（等待外部结果，如后台 `batch_task` 完成后唤醒）
  - `goal_not_met_yet`（目标尚未完成，可继续推进）
- **隐藏续接（hidden continuations）与防空转护栏**：仅当最新一轮助手消息已持久写入检查点、阻塞原因为 `goal_not_met_yet`、评估期间线程未被修改且未触发无进展熔断时，DeerFlow 才会注入隐藏续接自动发起下一轮。默认上限为 **8 次隐藏续接**；连续 **2 次**相同无进展评估会触发熔断停止。
- **用户优先与硬停止边界**：`/goal clear` 或用户的任何新输入都优先于排队中的隐藏续接；遇到 Token 预算硬停、循环检测硬停或步数上限时，自动续接会立即停止，但目标保持活跃以便用户后续接手。目标满足并在运行成功收口后，系统会清除 `goal` 并在检查点中记录 `goal_outcome`。

### 10.7.2 带密钥 PII 脱敏（`pii_redaction`）

对于合规敏感的企业部署，DeerFlow 提供默认关闭的确定性 PII 脱敏能力（`PiiRedactionConfig`，位于 `backend/packages/harness/deerflow/config/pii_redaction_config.py`）：

```yaml
pii_redaction:
  enabled: true
  token_secret: $DEERFLOW_PII_TOKEN_SECRET  # 启用时必填，至少 16 字符的随机密钥
  redact_email: true
  redact_api_key: true
  redact_credit_card: true
  redact_phone: true
  redact_national_id: true
```

安全设计要点：
- **带密钥 HMAC 占位符**：所有检测到的敏感标识符都会被改写为基于 `token_secret` 计算的 128 位 HMAC 摘要（编码为 base-26 字母占位符）。同一部署内相同原值映射到一致占位符便于推理关联，但无法离线暴力反推，也无法跨部署关联；服务端不持久化任何「占位符 → 原文」映射表。
- **全链路覆盖**：脱敏覆盖用户消息、远程工具返回、上下文压缩输入、重新注入的摘要、LLM 标题生成输入、`/goal` 评估器输入、隐藏续接消息以及记忆写入（含压缩前刷盘），同时保留原始线程展示文本与本地回退标题供用户查看。

## 10.8 内置知识检索子系统（`deerflow/knowledge/`）

DeerFlow 2.3.0-dev 已内置提供商无关的私有知识检索子系统 `deerflow/knowledge/`，开发者无需自行编写自定义 RAG 中间件即可接入企业文档库与知识图谱，同时与第九章的 JSON Memory 保持清晰边界：

| 维度 | 第九章 JSON Memory | 第十章 `deerflow/knowledge/` 知识检索 |
| --- | --- | --- |
| **存储内容** | 用户画像、偏好、纠偏与跨会话事实（`user_profile` / `facts` JSON） | 企业私有文档库、已发布 Wiki 条目、实体与关系图谱 |
| **检索方式** | 按置信度与类别筛选注入 Prompt，不做向量检索 | 通过只读工具按需查询外部知识提供方（如 RAGFlow、LightRAG） |
| **引用与作用域** | 作为系统记忆注入，无文档页码引用 | 支持按对话/按自定义 Agent 限定 `knowledge_scope` 与可点击内联引用 |

### 10.8.1 提供商无关配置：`KnowledgeBaseConfig`

`backend/packages/harness/deerflow/config/knowledge_base_config.py` 定义了极其精简的 `KnowledgeBaseConfig`，仅控制能力开关与前端作用域选择器是否启用：

```python
class KnowledgeBaseConfig(BaseModel):
    """Hot-reloadable DeerFlow knowledge capability settings."""

    enabled: bool = Field(default=False)
    scope_selection_enabled: bool = Field(default=False)
```

连接地址、API Key、数据集白名单与召回参数均属于 `tools` 列表中的具体工具条目（例如 `tools[].name: knowledge_search`），绝不写在 `knowledge_base` 块中。

### 10.8.2 内置知识工具与内联引用契约

`backend/packages/harness/deerflow/knowledge/tools.py` 暴露三个稳定的只读 Agent 工具入口（均使用 `response_format="content_and_artifact"`）：

- **`knowledge_search`**：检索当前轮次作用域内可访问的文档证据。
- **`knowledge_entries_search`**：检索已发布的 Wiki 与知识条目。
- **`entity_relations_search`**：检索上游实体与关系路径（明确提示返回路径可能不完整，缺失不代表否定关系）。

所有工具在描述与格式化输出中强制执行统一的**可点击内联引用契约**：模型必须精确引用工具返回的 `[citation:Title](#knowledge-source-ID)` 链接，严禁编造来源定位符。前端会将这些内联引用及回答底部的来源列表渲染为可点击的**检索时快照**（包含原始摘录、数据集名、文档名与页码），即便经由普通 `task` 子代理转发或重新加载页面后依然可查验，且不向模型或前端暴露数据集 ID 与 API Key。

### 10.8.3 内置社区提供商：RAGFlow 与 LightRAG

DeerFlow 在 `backend/packages/harness/deerflow/community/` 下内置了两个开箱即用的社区提供商实现：

1. **RAGFlow（`deerflow/community/ragflow/tools.py`）**：
   - 自动解析配置的租户级 `datasets` 白名单，按 **Embedding 模型分组并并行检索**，避免混合 Embedding 模型导致提供商报错；
   - 支持可选的 `list_knowledge_bases` 工具（仅返回名称，隐藏真实数据集 ID）；
   - 配置参数（`_RAGFlowRetrievalSettings`）包括 `base_url`、`api_key`、`datasets`、`timeout`、`page_size`、`similarity_threshold`、`vector_similarity_weight`、`top_k`、`max_chars_per_chunk`、`max_total_chars`。

```yaml
knowledge_base:
  enabled: true
  scope_selection_enabled: true

tools:
  - name: knowledge_search
    group: knowledge
    use: deerflow.community.ragflow.tools:knowledge_search_tool
    base_url: http://localhost:9380
    api_key: $RAGFLOW_API_KEY
    datasets:
      - dataset-id-1
    page_size: 8
    similarity_threshold: 0.2
    vector_similarity_weight: 0.3
    max_chars_per_chunk: 800
    max_total_chars: 8000
```

2. **LightRAG（`deerflow/community/lightrag/tools.py`）**：
   - 面向基于知识图谱与混合索引的 LightRAG 服务，支持五种检索模式 `mode`：`naive`、`local`、`global`、`hybrid`、`mix`（默认 `mix`，刻意排除跳过索引的 `bypass` 模式）；
   - 配置参数（`_LightRAGRetrievalSettings`）包括 `base_url`（默认 `http://localhost:9621`）、`api_key`（无认证部署可省略）、`mode`、`timeout`、`top_k`（默认 `60`，上限 `1000`）、`chunk_top_k`、`max_chars_per_chunk`、`max_total_chars`。

### 10.8.4 Composer 知识选择器与自定义 Agent `knowledge_scope` 默认值

当启用 `knowledge_base.scope_selection_enabled: true` 且配置了 RAGFlow `knowledge_search` 时：
- **Composer Knowledge 选择器**：主对话与自定义 Agent 对话输入框旁均会出现图标化的 **Knowledge** 选择器，支持在「全部允许数据集」「选定数据集/文件（单条消息最多选 1000 个文档，单数据集超 100 个时分批校验）」或「本轮关闭检索」间切换。
- **不可变快照与权限交集**：每条发出的用户消息都会保存不可变的作用域快照；Gateway 在准入时校验该快照并与运维配置的数据集白名单取交集，将其作为仅执行期可见的上下文透传给原生及持久化子代理，同时从模型输入与外部 Trace 中剔除。
- **自定义 Agent `knowledge_scope` 默认值**：管理员可在 **Agents → Agent settings** 或 Agent 创建/更新 API 中为自定义 Agent 配置默认 `knowledge_scope`（包括可选文件过滤或默认关闭）。该默认值仅作默认范围，不是权限边界——单条消息的显式选择会覆盖它，运维白名单始终在检索时强制生效；若在工具访问设置中移除了 `knowledge` 工具组，系统会自动清空已保存的默认 `knowledge_scope`。

### 10.8.5 通过 `extensions.middlewares` 扩展上下文治理

如果企业需要在不修改 DeerFlow 内置中间件源码的前提下叠加定制治理（如领域护栏、工具调用审计、额外上下文注入），可以通过运维受控的 `config.yaml` 或 `extensions_config.json` 中的 `extensions.middlewares` 注册自定义 `AgentMiddleware`：

```yaml
extensions:
  middlewares:
    - my_company.deerflow_mw:AuditLoggingMiddleware
    - class: my_company.deerflow_mw:DomainGuardrailMiddleware
      kwargs:
        strict_mode: true
      apply_to: both   # 可选 both（默认）| lead | subagent
```

运行时语义（参见 `docs/guide/knowledge-retrieval.md`）：
- 支持零参字符串格式 `module.path:ClassName` 或对象格式 `{class, kwargs, apply_to}`（`kwargs` 值必须为 JSON 兼容类型）；
- 加载位置位于内置运行时中间件与循环/Token 护栏之后，终结响应/安全/澄清尾部之前；
- 缺包、类无效或构造异常会在 Agent 创建期直接显式失败；Gateway 的技能/MCP 切换接口不会暴露 `extensions.middlewares` 的写入口，确保其始终处于运维受控边界内。

## 本章小结

本章基于 DeerFlow 2.3.0-dev 源码梳理了完整的上下文工程与私有知识检索体系：

1. **自动摘要与状态通道**：`SummarizationConfig` 通过 `trigger`（`tokens` / `messages` / `fraction`）、`keep`、`trim_tokens_to_summarize` 与 `summary_prompt` 驱动有界分块压缩；`ThreadState` 通过 `goal`、`goal_outcome`、`viewed_images`、`skill_context`、`tool_artifacts`、`task_notes`、`task_history`、`summary_text`、`durable_context_snapshot`、`background_tasks` 与 `imported_history` 等通道维持长任务连续性。
2. **可观测性与手动控制**：`ContextUsageMiddleware` 在模型调用边界记录分来源近似 Token 快照，支撑 `GET /api/threads/{id}/token-usage` 与 Composer Context Ring；`/compact` 提供多 Worker 安全的手动压缩并在活跃运行冲突时返回 HTTP 409。
3. **连续性、目标与隐私保护**：`task_continuity` 提供 `task_notes` 工作笔记与 `history_search`/`history_read` 原文召回；`/goal` 通过类型化阻塞原因与隐藏续接驱动目标闭环；`pii_redaction` 使用带密钥 HMAC 占位符保护模型边界隐私。
4. **内置知识检索与扩展**：`deerflow/knowledge/` 提供 `KnowledgeBaseConfig`、`knowledge_search` / `knowledge_entries_search` / `entity_relations_search`、RAGFlow 与 LightRAG 社区提供商、`knowledge_scope` 默认值及 `[citation:Title](#knowledge-source-ID)` 可点击引用，并与第九章的 JSON Memory 职责分明；更深层的企业定制可通过 `extensions.middlewares` 安全挂载。

---

**下一步**：阅读第十一章，了解 MCP Server 的协议规范与 DeerFlow 集成方式。
