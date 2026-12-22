# 第十九章 · Terminal Workbench、Projects 与会话分享

> **本章目标**：
> 1. 掌握嵌入式终端工作台（Terminal Workbench / TUI）的架构设计与无头模式（`--print` / `--json`），理解其如何直接运行在 `DeerFlowClient` 之上并通过共享数据库与 Web UI 互通会话
> 2. 深入 Projects 工作区机制：有界请求级 `<project>` 指令注入、受追踪的 Project Memory（30 条事实 / 2 KiB 渲染上限）、规则变更确认生命周期与文档架（Document Shelf）
> 3. 理解会话分享（Conversation Sharing）的只读快照（`/share/<token>`）安全边界、内容脱敏规则以及“Continue in my workspace”独立工作区 Fork 的记忆隔离语义

---

## 19.1 Terminal Workbench（TUI）：嵌入式终端工作台

在日常研发、运维脚本或远程 SSH 会话中，开发者往往希望不启动整套 Gateway、Nginx 与 Next.js 前端，就能直接使用完整的 DeerFlow Agent 能力。DeerFlow 2.3 提供的 **Terminal Workbench（`deerflow` CLI / TUI）** 正是为此而生。

### 19.1.1 嵌入式定位与可选依赖

TUI 直接运行在嵌入式 `DeerFlowClient` 之上——**无需 Gateway、前端、Nginx 或 Docker 服务**，同时完整复用同一份 `config.yaml`、Checkpointer、Skills、Memory、MCP 与 Sandbox 配置。Textual UI 依赖以可选 extra 形式发布：

```bash
uv pip install 'deerflow-harness[tui]'   # 安装可选的 textual 依赖
```

### 19.1.2 启动模式与无头自动化（`--print` / `--json`）

`backend/packages/harness/deerflow/tui/cli.py` 中的 `LaunchPlan` 以纯函数方式解析命令行与环境参数，统一支持交互式终端与 CI/脚本无头流水线：

| 命令 | 行为说明 |
|------|----------|
| `deerflow` | stdin/stdout 为 TTY 时启动交互式 Textual TUI；无 TTY 且无无头参数时输出引导提示而不挂起 |
| `deerflow --tui` / `DEER_FLOW_TUI=1` | 强制启动 TUI（若未安装 `textual` 给出明确诊断） |
| `deerflow --tui-transparent` | 使用终端默认透明背景（Textual `ansi_default`），保留真彩色前景与选中高亮 |
| `deerflow --cli` | 单次强制使用经典无头模式 |
| `deerflow --continue` | 恢复最近活跃的会话线程 |
| `deerflow --resume=THREAD` | 按非空 `thread_id` 或精确标题恢复会话（`=` 形式兼容以 `-` 开头的 ID） |
| `deerflow threads list [--json] [--limit N]` | 复用配置的 Checkpointer 列出历史会话（按最近活动排序） |
| `deerflow --print "summarize this repo"` | 无头单次问答，结果写入 stdout；支持管道输入 `echo "q" \| deerflow --print` |
| `deerflow --json "hello"` | 无头输出换行分隔的 NDJSON `StreamEvent` 流 |
| `deerflow --recursion-limit 250 --print "task"` | 覆盖无头运行的 LangGraph super-step 上限（默认 `100`） |

**无头失败退出码契约**：
- 模型提供商错误（如 API Key 过期）通常会被 LLM 错误中间件转换为带 `deerflow_error_fallback` 标记的最终 AI 消息。无头模式同样将其视为失败：
  - `--print` 仍会将回退文本输出到 stdout，同时在 stderr 打印 `Error: LLM request failed (error_type=…, error_reason=…)` 并以退出码 **`1`** 结束。
  - `--json` 在流末尾追加一条 `{"type": "error", ...}` 终端记录并以退出码 **`1`** 结束。
- 当 stdout 非 UTF-8（例如 Windows 重定向后的 ANSI 代码页）时，`--json` 自动转义非 ASCII 字符，`--print` 将不可编码字符替换为 `?` 而非崩溃（设置 `PYTHONUTF8=1` 可强制 UTF-8）。

### 19.1.3 “纯逻辑内核 + Textual 外壳”分层架构

为了在不依赖真实模型和终端界面的情况下实现高覆盖率单测，TUI（`backend/packages/harness/deerflow/tui/`）严格划分为**零 Textual 依赖的纯逻辑层**与 **Textual 适配层**：

```
┌──────────────────────────────────────────────────────────────────────┐
│  Textual 外壳层 (app.py / widgets/composer.py)                        │
│  • DeerFlowTUI(App): 组合 Header / Transcript / Status / Composer    │
│  • 工作线程运行同步 DeerFlowClient.stream()                           │
│  • 通过 call_from_thread() 将 Action 封送回 UI 主线程                 │
│  • ~16 fps 合并重绘，滚动回看时锁定阅读位置                           │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ StreamEvent → Reducer Actions
┌───────────────────────────────▼──────────────────────────────────────┐
│  纯逻辑内核层 (无 Textual 依赖，可直接用合成 StreamEvent 单测)          │
│  • cli.py              启动规划 (LaunchPlan) + 无头 --print / --json  │
│  • session.py          构建 DeerFlowClient + Checkpointer + 持久化写手 │
│  • runtime.py          StreamEvent -> Reducer Action 翻译与线程驱动   │
│  • view_state.py       ViewState + reduce(state, action) 纯状态机     │
│  • command_registry.py 斜杠命令注册与解析                              │
│  • render.py / message_format.py / input_history.py / theme.py       │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ 专用后台事件循环 (_LoopThread)
┌───────────────────────────────▼──────────────────────────────────────┐
│  共享持久化层 (persistence.py -> ThreadMetaWriter)                    │
│  • 首轮写入 threads_meta (user_id="default")，结束后回写生成标题       │
│  • 与 Gateway 共享同一 SQLite / PostgreSQL 库时自动出现在 Web UI 侧边栏│
└──────────────────────────────────────────────────────────────────────┘
```

### 19.1.4 斜杠命令、中断保护与 Web UI 共享可见性

TUI 内置丰富的 `/` 命令面板，支持 Unicode 空白分隔参数、多行代码粘贴保留缩进，以及 `/<skill-name> task` 激活任意已启用 Skill：

- **会话与视图**：`/help`、`/new`、`/clear`（仅清空终端当前显示行，**不删除**持久化历史）、`/resume [id-or-title]`、`/threads`（别名 `/switch`）、`/quit`。
- **目标与配置**：`/goal <condition>` / `/goal` / `/goal clear`、`/model`（打开模型选择弹窗）、`/skills`、`/tools`、`/mcp`、`/memory`（显示已存储事实数与当前摘要）、`/uploads`、`/usage`、`/config`。
- **中断与并发防竞态**：按下 `Esc` / `Ctrl+C` 中断运行后，来自旧 Run 的迟到流事件会被状态机丢弃，绝不污染新 Run 的状态或统计；若某条工具调用（如长耗时 Shell 命令）已在执行中，同会话新消息会被暂留提示（避免双 Run 互相覆盖历史），用户仍可通过 `/new` 或 `/resume` 切换会话，或在退出时等待当前步骤安全收尾（再次按 `Ctrl+C` 可立即强退）。

**与 Web UI 共享持久化（`persistence.py`）**：
- 当使用 SQLite 或 PostgreSQL 后端时，`ThreadMetaWriter` 在首轮对话时为本地 `default` 用户写入 `threads_meta` 记录，并在标题生成后异步同步标题（所有数据库异步操作固定在独立的 `_LoopThread` 后台事件循环上执行，以匹配 SQLAlchemy AsyncEngine 的事件循环绑定要求）。
- **路径与 Schema 对齐**：
  - 使用 SQLite 且 `database.sqlite_dir` 为相对路径时（默认 `.deer-flow/data`），`make dev` 是从 `backend/` 目录启动 Gateway 的，因此应从 `backend/` 启动 `deerflow`，或将 `database.sqlite_dir` 配置为绝对路径。
  - 使用 PostgreSQL 时，TUI 与 Gateway 必须配置相同的 `database.postgres_schema`。

---

## 19.2 Projects：有界指令、受追踪项目记忆与文档架

Projects 将一组相关会话组织在共享的项目名称、指令、受追踪记忆池和文档架（Document Shelf）之下，核心逻辑位于 `backend/packages/harness/deerflow/projects/` 与 `backend/packages/harness/deerflow/persistence/projects/`。

### 19.2.1 成员归属与有界 `<project>` 指令注入

- **显式归属不变量**：会话在创建时选定项目，或后续通过移动菜单加入/移出项目；**普通对话运行绝不会修改会话的项目归属**。
- **请求级钉住（Pinned Snapshot）**：每次在成员会话上发起 Run 时，Gateway 会在准入阶段一次性钉住项目当前状态，将指令渲染为有界的请求级 `<project>` 块注入本次请求——**该块绝不写入系统提示词模板，也不进入持久化对话历史**，确保每次新 Run 都能看到最新保存的指令。
- **硬字节上限（拒绝而非静默截断）**：项目指令受 `projects.instructions_max_bytes` 约束（默认 **8192** UTF-8 字节，可配置范围 `256–262144`）。多字节中文字符按 UTF-8 实际字节长度计费；超限写入直接返回 HTTP **`422`**，绝不静默截断。
- **并发编辑冲突保护**：若另一浏览器标签页修改了指令或晋升（Promote）了一条项目记忆，前端编辑器会保留当前草稿并在下方展示最新已保存版本，要求用户合并并确认审阅后方可保存。

### 19.2.2 受追踪的 Project Memory（30 条事实 / 2 KiB 上限）

开启 DeerMem 自动记忆后，项目内会话除了维护用户个人记忆池，还会自动在独立项目池中沉淀项目级事实。其硬性配额定义在 `backend/packages/harness/deerflow/projects/memory.py`：

```python
# backend/packages/harness/deerflow/projects/memory.py

MAX_FACTS = 30
MAX_BYTES = 2048
MAX_FACT_LENGTH = 300
```

- **单次抽取、双池分流**：同一次 LLM 记忆抽取调用会同时分类用户事实与项目事实。仅满足 `scope="project"`、`durability="durable"`、`authority="descriptive"`、长度 `<= 300` 字符且置信度 `0.7 <= confidence <= 1.0` 的事实才能准入项目工作集。
- **完整条目渲染与优先级**：`render_memory()` 按完整条目逐行转义拼接，严格限制最多 **30 条事实**且完整渲染块不超过 **2048 字节（2 KiB）**；注入后的项目记忆明确作为背景参考，**优先级低于显式项目指令与当前用户请求**。
- **Pre-screen 与提交语义**：只要项目池处于启用状态，共享抽取调用就会对每个合格批次执行（即使 user-memory pre-screen 倾向跳过）；项目池写入在用户池提交之后以 best-effort 方式执行，失败时单独记录 `project_memory_apply_success: false` 而不回滚或重放已提交的用户池写入。
- **Revision 围栏（Fencing）**：用户在页面删除、晋升（原子写入指令并移除原事实）或关闭自动抽取时，会递增项目记忆 `revision`，从而拦截仍在队列中的陈旧抽取结果，防止回写覆盖人工编辑。

### 19.2.3 规则变更确认生命周期（Confirmed Rule Changes）

对于团队规范、审批口径等容易随时间演进的项目事实，所有者可以在 **Projects → Instructions → Project memory** 中将其标记为**受追踪规则（Tracked Rule）**，即使该条事实因工作集滚动被裁剪出普通 30 条列表，仍保持可寻址与版本可追溯：

| API 端点 | 作用与核心参数 |
|----------|----------------|
| `PUT /api/projects/{project_id}/memory/{fact_id}/lifecycle` | `operation: "track"`（可选 `effective_on`）将事实升级为受追踪规则；`operation: "retire"` 配合 `effective_on`、`source_thread_id`、`source_message_seq` 与精确 `source_quote` 确认替换（`successor_fact_id` 或 `successor_text`）或仅撤销 |
| `GET /api/projects/{project_id}/memory` | 返回分页的 `retained_rules`（活跃/已撤销/已替代版本，默认每页 30 条，`rules_limit` 1–100）以及经来源验证的待审建议 `pending_rule_changes` |
| `DELETE /api/projects/{project_id}/memory/rule-proposals/{proposal_id}` | 忽略某条变更建议，且后续重处理同一消息源时不会撤销该忽略决定 |

- **时态查询（Temporal Lookup）**：当用户询问 `as of YYYY-MM-DD`、`截至 YYYY-MM-DD` 或 `YYYY-MM-DD 当时` 生效的规则时，Gateway 会按指定日期解析规则版本链（当前查询默认使用当天 UTC 日期），每次新 Run 最多选取两条不同规则参与上下文，若来源会话被移出或删除则对应证据自动失效。

### 19.2.4 文档架（Document Shelf）、归档只读与回收站

每个项目内置用户策展的文档架，支持上传（复用 `uploads.max_file_size` 默认 50 MiB，内容去重返回 `200`，超限返回 `413`）、从成员会话产物“保存到项目”以及将文档附加到目标会话：

- **Agent 检索工具与 `<documents>` 索引**：成员会话每次 Run 会收到基于钉住快照渲染的 `<documents>` 索引（受 `projects.shelf_index_max_entries=50` 与 `projects.shelf_index_max_bytes=4096` 约束），Agent 可调用 `list_project_documents`、`read_project_document` 与 `search_project_documents`（按字符预算 `search_max_chars_per_document=1_000_000` / `search_max_total_chars=8_000_000`）按需翻页和检索。
- **自动单行摘要**：默认开启（`projects.summaries_enabled: true`），对新上传或晋升的文档异步生成不超过 `summary_max_bytes=256` 字节的单行摘要，渲染进 `<documents>` 索引以辅助模型选读。
- **归档只读语义**：归档项目冻结一切写入（上传、保存到项目、删除、记忆采集），但已有会话仍可正常运行并读取项目指令、记忆与文档架。
- **回收站（`/workspace/trash`）**：删除单个文档或整个项目会将文件移入回收站，保留原始字节与来源项目快照 `projects.trash_retention_days` 天（默认 30 天），支持恢复到原项目或新项目（遇到内容相同文件自动合并）以及立即清空。

---

## 19.3 会话分享（Conversation Sharing）与工作区 Fork

DeerFlow 2.3 支持将已完成当前轮次的会话冻结为**公开只读快照链接（`/share/<token>`）**，供未登录访问者浏览，并允许已登录用户一键 **Continue in my workspace** 派生出完全独立的个人会话继续协作。

### 19.3.1 快照存储与配额上限

分享功能依赖 SQLite 或 PostgreSQL 持久化（`backend/packages/harness/deerflow/persistence/thread_shares/`），**无需额外搭建公网对象存储**：冻结后的对话文本与产物文件字节均直接存入数据库表，天然随数据库备份，且多 Worker 节点读取到完全一致的不可变快照。

| 维度 | 默认值 / 硬性上限 | 超限行为 |
|------|-------------------|----------|
| 链接有效期 | 默认 **7 天**，可选范围 **1 小时 – 30 天** | 过期后返回 `404`，可通过原弹窗主动撤销以释放存储字节 |
| 单会话活跃链接数 | 最多 **10 个** | 拒绝创建新链接 |
| 可见历史行数 | 最多 **10,000 行** | 整份快照拒绝创建，返回 `413` |
| 对话 JSON 体积 | 最多 **10 MiB** | 返回 `413` |
| 产物文件数量与大小 | 最多 **64 个**，单文件 **≤ 20 MiB**，总计 **≤ 100 MiB** | 返回 `413` |

### 19.3.2 脱敏与安全边界

分享快照遵循严格的最小暴露原则：

1. **包含与排除范围**：
   - **包含**：创建时刻的可见对话历史、作为产物呈现的 `outputs/` 文件，以及**工具结果文本**（因此分享前需审阅对话中工具输出是否含敏感信息）。
   - **严格排除**：用户上传文件（`uploads/`）、隐藏消息（如 `hide_from_ui: true` 的观测/提示消息）、系统提示词、执行元数据。后续原会话新增的消息或文件修改不会影响已创建的快照。
2. **令牌即凭证**：服务端仅存储随机 Token 的哈希值，原始 Token 仅在创建响应中返回一次（`GET /threads/{id}/shares` 绝不回显 Token）。公开读取响应强制禁用浏览器缓存、Referer 透传与搜索引擎索引。
3. **只读预览沙箱**：分享页无输入框与源工作区控件；支持 Markdown、纯文本（预览截断 512 KiB）、CSV/TSV、图片、PDF 与静态 HTML 预览，**HTML 中的脚本、表单与网络请求全部被拦截**，外部图片保持屏蔽；页面在切回前台及可见状态下每 30 秒重新校验链接有效性，删除源会话会自动令其所有分享链接失效。

### 19.3.3 “Continue in my workspace” 独立 Fork 语义

访问者点击 **Continue in my workspace**（未登录时先完成登录再跳回）会调用 `POST /api/shares/{token}/fork`，携带客户端生成的幂等 UUID `request_id`，在访问者自己的工作区创建一个全新且独立的会话（`backend/app/gateway/share_fork.py`）：

- **零权限/环境继承**：新会话使用**访问者自己的默认 Agent 与权限**，**绝不继承**分享者的自定义 Agent、所属 Project、Sandbox、上传文件、工具调用上下文或凭证；原会话的工具结果以历史助手文本形式导入。即使原分享链接随后被撤销，已 Fork 的会话依然可以正常使用。
- **跨用户记忆隔离（Origin Tracking）**：
  - 导入的历史消息仅作为模型上下文，而非访问者本人所说，因此在记忆抽取（包括上下文压缩触发的抽取）中会**自动跳过导入轮次**，仅对访问者在新会话中发出的新轮次进行记忆提取。
  - 在默认 DeerMem 后端下，抽取提示还会被明确告知该会话延续自他人对话，防止助手复述分享者姓名或偏好时被误记为访问者的个人事实。
  - 来源标记保存在服务端持有的线程状态中，跨压缩、分支（Branch）与后续 Run 持续保留；若检查点存储不可用导致无法写入来源标记，Run 会拒绝并返回 `503` 以防污染记忆。
- **产物导入的 POSIX 约束**：导入包含产物文件的分享快照需要 Gateway 运行在 POSIX 宿主机上，非 POSIX 宿主机在创建任何状态前直接返回 `422`。

### 19.3.4 完整 API 契约（前缀 `/api`）

| 方法与路径 | 访问权限与行为 |
|------------|----------------|
| `POST /threads/{id}/shares` | 需会话所有者 `threads:write` + `runs:read`；在独占线程准入下捕获最新空闲根 Checkpoint（可选 `checkpoint_id` 乐观锁，过旧返回 `409`；运行中返回 `409`）；返回 `201`、一次性 `token` 与快照坐标 |
| `GET /threads/{id}/shares` | 需所有者 `threads:read`；返回最多 100 条链接摘要（活跃优先、待清理过期次之、已撤销在后），不返回 Token |
| `DELETE /threads/{id}/shares/{share_id}` | 需所有者 `threads:write`；撤销访问权限并立即删除数据库中存储的对话与文件字节 |
| `GET /shares/{token}` | 匿名能力读取；返回可见消息、产物清单、Checkpoint 与序号；过期/撤销/未知 Token 统一返回 `404` |
| `GET`, `HEAD /shares/{token}/artifacts/{path}` | 仅可读取快照清单内的已拷贝产物，支持 HTTP Byte Ranges 与 `?download=true` |
| `POST /shares/{token}/fork` | 需已登录访问者 `threads:write`；请求体携带 UUID `request_id`（重复请求幂等复用已完成导入）；返回新 `thread_id` |

> **关键状态码速查**：`404`（过期/撤销/未知 Token）、`409`（源会话正在运行或 `checkpoint_id` 过旧）、`413`（超过行数/体积/产物上限）、`422`（非 POSIX 宿主机导入含产物快照）、`503`（未启用 SQL 持久化或检查点存储不可用）。

---

## 19.4 关键源码索引

| 子系统 | 文件路径 | 职责 |
|--------|----------|------|
| TUI 入口与无头模式 | `backend/packages/harness/deerflow/tui/cli.py` | `LaunchPlan`、`--print` / `--json`、退出码契约 |
| TUI 状态机与渲染 | `backend/packages/harness/deerflow/tui/{view_state,runtime,render,command_registry}.py` | 纯函数 Reducer、流事件翻译、斜杠命令注册表 |
| TUI Textual 应用 | `backend/packages/harness/deerflow/tui/app.py` | `DeerFlowTUI`、工作线程封送、模态选择器 |
| TUI 共享持久化 | `backend/packages/harness/deerflow/tui/persistence.py` | `ThreadMetaWriter`、`_LoopThread`、`threads_meta` 写入 |
| Projects 配置 | `backend/packages/harness/deerflow/config/projects_config.py` | `ProjectsConfig`（指令字节上限、文档架索引与检索预算、摘要、回收站） |
| 项目记忆与规则 | `backend/packages/harness/deerflow/projects/{memory,rules,rule_proposals}.py` | `MAX_FACTS=30` / `MAX_BYTES=2048`、`ProjectMemoryRepository`、规则版本链与时态解析 |
| 项目上下文与文档架 | `backend/packages/harness/deerflow/projects/{context,documents,summaries,tools,trash}.py` | `<project>` / `<documents>` 渲染、文档工具、摘要与回收站清理 |
| Projects 路由 | `backend/app/gateway/routers/{projects,project_documents,project_thread_files,trash}.py` | 项目 CRUD、记忆生命周期、文档架与回收站 REST API |
| 分享持久化与服务 | `backend/packages/harness/deerflow/persistence/thread_shares/{model,sql}.py` | 快照与产物字节数据库表及查询 |
| 分享快照与 Fork | `backend/app/gateway/{share_snapshot,share_fork}.py` | 独占快照捕获、脱敏过滤、幂等工作区 Fork 与记忆来源标记 |
| 分享路由 | `backend/app/gateway/routers/shares.py` | `/threads/{id}/shares` 与 `/shares/{token}` 全套端点 |

---

## 本章小结

1. **Terminal Workbench（TUI）**：通过“纯逻辑内核 + Textual 外壳”直接运行在嵌入式 `DeerFlowClient` 之上，既满足终端用户的低延迟交互，又通过 `--print` / `--json` 成为脚本与 CI 流水线的可编程入口，并借助 `threads_meta` 实现与 Web UI 的无缝历史互通。
2. **Projects**：以请求级钉住的 `<project>` 指令（默认 8 KiB 硬上限）、独立受追踪的 Project Memory（30 条 / 2 KiB + 规则变更确认与时态回溯）以及用户策展的文档架，将零散对话升级为长期演进的协作知识空间。
3. **Conversation Sharing & Workspace Fork**：基于数据库内不可变快照与哈希 Token 实现零外部对象存储的安全只读分享，并通过严格的权限隔离与跨用户记忆来源追踪，让“Continue in my workspace”既便捷又无数据串扰风险。

---

**上一章**：[第十八章 · Computer Use 与智能浏览器控制](./18-computer-use-browser-control.md)
**下一步**：[附录 A · 配置项速查表](./appendix-a-config.md)
