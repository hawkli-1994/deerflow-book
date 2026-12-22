# 附录 D · 术语表（Glossary）

本术语表汇总了 DeerFlow 文档（含 2.1–2.3 平台扩展与多端生态）中出现的核心术语，按字母顺序排列。每个条目包含：英文原名、中文释义、相关章节。

---

## A

### action_fingerprint
- **英文原名**：Action Fingerprint
- **释义**：HITL 工具审批中的确定性动作指纹（由 `deerflow.approvals.policy.action_fingerprint` 根据工具描述符、调用参数与 `policy_digest` 计算），用于在审批暂停与恢复执行之间校验工具调用未被篡改。
- **相关章节**：第十三章（Human-in-the-Loop）

### Agent
- **英文原名**：Agent
- **释义**：具备自主决策能力的 AI 实体，能够接收输入、调用工具、生成输出并维持状态。DeerFlow 的 Agent 基于 LangGraph 编排，支持多轮对话与工具链执行。
- **相关章节**：第五章（Agent 核心）、第七章（Sub-Agent）

### Agentic Browser Control / Browser Live
- **英文原名**：Agentic Browser Control / Browser Live
- **释义**：基于 Playwright 的有状态浏览器自动化子系统，通过 8 个 `browser_*` 工具、无障碍树 `[ref]` 稳定寻址、本地 DNS 固定 SOCKS5 代理（`BrowserEgressProxy`）防 SSRF，以及支持二进制 JPEG 协商的 WebSocket 实时画面流（Browser Live）实现安全网页操作。
- **相关章节**：第十八章（Computer Use 与智能浏览器控制）

## B

### BatchContinuations
- **英文原名**：Batch Continuations
- **释义**：持久化原生子代理批处理（`subagent_batches`）完成后的幂等续跑机制。通过 `batch_continuation_key(batch_id)` 生成幂等键，在批处理全部条目结束时自动触发父会话继续汇总与后续推理。
- **相关章节**：第七章（Sub-Agent）、附录 A（配置参考）

## C

### Capability Center
- **英文原名**：Capability Center
- **释义**：DeerFlow 工作区的能力中心与目录层（`deerflow.capabilities.catalog.PluginManifest` 与 `deerflow.capabilities.business`），统一管理平台与个人 MCP 配置、全栈插件、内置能力（如 Computer Use 驱动安装状态）的所有权边界与启用状态。
- **相关章节**：第十八章（Computer Use 与智能浏览器控制）、附录 A（配置参考）

### Checkpoint
- **英文原名**：Checkpoint
- **释义**：在 Agent 执行流程的关键节点保存的完整状态快照。支持审批拒绝后的断点恢复、会话分支、历史回溯与分享快照捕获，确保任务不丢失。
- **相关章节**：第十三章（Human-in-the-Loop）、第十九章（Terminal Workbench、Projects 与会话分享）

### Composer Context Ring
- **英文原名**：Composer Context Ring（`ContextUsageRing`）
- **释义**：Web 工作区输入框旁的环形上下文占用指示器（`frontend/src/components/workspace/context-usage-ring.tsx`），基于模型声明的 `context_window` 与实时 Token 消耗展示当前对话上下文占比。
- **相关章节**：第十章（Context Engineering）、附录 A（配置参考）

### Computer Use (CUA)
- **英文原名**：Computer Use Agent (CUA)
- **释义**：受 HITL 强制审批门控的按会话桌面自动化 Sidecar（`computer_use`）。支持 `remote_cua`（隔离桌面桥接/`cua-spacesd`）与 `local_cua_driver`（单用户本地有界驱动）两种后端，收敛在 8 个底层驱动工具，配备时间有界租约、控制权仲裁（`idle`/`agent`/`human`）与纯内存瞬态观测隔离。
- **相关章节**：第十八章（Computer Use 与智能浏览器控制）

### Context Engineering
- **英文原名**：Context Engineering
- **释义**：上下文工程，指对 Agent 推理上下文进行管理的技术集合，包括上下文注入、过滤、摘要压缩（`SummarizationConfig`）与 Token 预算管理。
- **相关章节**：第十章（Context Engineering）

### Conversation Sharing / Workspace Fork
- **英文原名**：Conversation Sharing / Workspace Fork
- **释义**：将空闲会话冻结为数据库内不可变只读快照链接（`/share/<token>`）的能力。公开链接仅暴露可见对话与产物清单（排除上传、隐藏消息与系统提示词）；已登录访问者可通过“Continue in my workspace”幂等 Fork 出独立会话，并自动标记来源以隔离跨用户记忆抽取。
- **相关章节**：第十九章（Terminal Workbench、Projects 与会话分享）

## D

### DeerMem
- **英文原名**：DeerMem（DeerMem v2）
- **释义**：DeerFlow 2.3 默认的内置可插拔记忆后端（`memory.manager_class: deermem`）。使用目录型 `storage_path`、`memory.json` 全局摘要、`agents/{agent_name}/facts/` 分片 Markdown 事实与 SQLite FTS5/BM25 词法索引，不依赖外部 Embedding 模型或向量数据库。
- **相关章节**：第九章（Memory）、第十九章（Terminal Workbench、Projects 与会话分享）、附录 A（配置参考）

## E

### Edge
- **英文原名**：Edge
- **释义**：LangGraph 工作流中的「边」，定义节点之间的流转规则。条件边（Conditional Edge）支持基于状态动态选择下一个节点。
- **相关章节**：第五章（Agent 核心）

## H

### Human-in-the-Loop (HITL) / HITL Approval
- **英文原名**：Human-in-the-Loop / HITL Tool Approval
- **释义**：人在回路与运行时工具审批机制（`hitl_approval`）。支持 `ask` / `auto` / `full` 三种模式、`allow_tools` / `deny_tools` / `always_ask_tools` 规则、独立审查模型与 `action_fingerprint` 防篡改校验，在写操作、未知 MCP/扩展工具或高危桌面操作前暂停等待人工或策略审批。
- **相关章节**：第十三章（Human-in-the-Loop）、第十八章（Computer Use 与智能浏览器控制）

## I

### IM Channels / Message Gateway
- **英文原名**：IM Channels / Message Gateway
- **释义**：面向外部即时通讯平台的纯出站（Outbound-only，无需公网回调 IP）消息网关（`channels:` 与 `channel_connections:`），支持 Telegram、Slack、Feishu/Lark、WeChat、WeCom、QQ、DingTalk、Buzz 等通道，内置用户身份绑定码、附件安全校验与多实例 `leader_lease` 主备仲裁。
- **相关章节**：附录 A（配置参考）

## M

### MCP (Model Context Protocol)
- **英文原名**：Model Context Protocol
- **释义**：模型上下文协议，由 Anthropic 提出的开放标准，用于标准化 AI 模型与外部工具/数据源的连接方式。DeerFlow 支持平台级、个人级与长耗时异步 MCP Tasks 接入。
- **相关章节**：第十一章（MCP Server）、附录 A（配置参考）

### Memory
- **英文原名**：Memory
- **释义**：记忆系统。DeerFlow 2.3 采用可插拔 `MemoryManager` 架构（默认后端为 `DeerMem`），通过 LLM 抽取、分片事实持久化与 FTS5/BM25 词法检索实现提示词注入，不包含外部 Embedding 或向量数据库；企业知识库与向量/图谱检索（如 RAGFlow、LightRAG）作为独立的 `knowledge_base` / `tools` 扩展接入。
- **相关章节**：第九章（Memory）、附录 A（配置参考）

### Middleware
- **英文原名**：Middleware
- **释义**：中间件，在 Agent 请求处理的前/后执行的横切逻辑，支持日志、限流、审计、审批、瞬态观测注入（如 `ComputerObservationMiddleware`）等扩展功能。
- **相关章节**：第五章（Agent 核心）、第十三章（Human-in-the-Loop）、第十八章（Computer Use 与智能浏览器控制）

## N

### Node
- **英文原名**：Node
- **释义**：LangGraph 工作流中的「节点」，代表一个执行单元（如调用 LLM、执行工具、更新状态）。
- **相关章节**：第五章（Agent 核心）

## P

### PluginContribution / deerflow_extension_api
- **英文原名**：PluginContribution / `deerflow_extension_api`
- **释义**：DeerFlow 全栈插件扩展契约包（`deerflow_extension_api`）。通过 `PluginContribution` 声明式注册浏览器前端模块（`BrowserModule` / `BrowserAssets`）、后端动作（`BackendAction`）、模型工具（`ModelTool` / `PluginToolResult`）、中间件与服务，并在运维受控的 `config.yaml` `plugins:` 块中显式加载。
- **相关章节**：附录 A（配置参考）

### Project Memory
- **英文原名**：Project Memory
- **释义**：归属于特定 Project 的独立受追踪事实池（`deerflow/projects/memory.py`），硬性上限为 30 条事实与 2 KiB 渲染上下文。支持人工删除、晋升至项目指令（Revision 围栏防陈旧抽取回写）、规则变更确认生命周期（`track` / `retire`）与按日期回溯的时态查询。
- **相关章节**：第十九章（Terminal Workbench、Projects 与会话分享）

## S

### Sandbox
- **英文原名**：Sandbox
- **释义**：沙箱，Agent 代码执行的安全隔离环境。DeerFlow 2.3 支持 8 种内置 Provider（`local`、`aio`、`vefaas`、`opensandbox`、`e2b`、`boxlite`、`boxd`、`tenki`），并提供网络出站白名单与多实例 Redis 所有权共享。
- **相关章节**：第八章（Sandbox）、附录 A（配置参考）

### Scheduled Tasks
- **英文原名**：Scheduled Tasks（`scheduler`）
- **释义**：持久化定时任务调度子系统，支持 `once`、`cron` 与 `interval` 三类触发计划、单用户公平并发上限（`scheduler.max_concurrent_runs_per_user`）、多实例租约崩溃恢复、目标停止条件评估与脱敏的主动 IM 通知投递。
- **相关章节**：附录 A（配置参考）

### Skill
- **英文原名**：Skill
- **释义**：技能，DeerFlow 的基本能力单元。Skill 是复合能力封装，包含 Prompt、Tool 集合与执行配置，面向特定业务场景（如研究、搜索、摘要）。
- **相关章节**：第二章（核心概念）、第六章（Skills & Tools）、第十二章（自定义 Skill）

### Sub-Agent
- **英文原名**：Sub-Agent
- **释义**：子代理，DeerFlow 的协作单元。将复杂任务分解给多个专业化 Agent 执行，通过 `SubagentConfig`、`subagent_runtime` 容量池与 `subagent_batches` 进行配置与调度（内置 `general-purpose` 默认 `max_turns=150`）。
- **相关章节**：第二章（核心概念）、第七章（Sub-Agent）、附录 A（配置参考）

## T

### Terminal Workbench (TUI)
- **英文原名**：Terminal Workbench (TUI)
- **释义**：基于 Textual 的嵌入式终端工作台（`deerflow-harness[tui]`），直接运行在 `DeerFlowClient` 之上而无需 Gateway 或 Docker。支持交互式斜杠命令、无头 `--print` / `--json` NDJSON 自动化模式，并可通过共享 SQLite/PostgreSQL 的 `threads_meta` 表与 Web UI 互通会话列表。
- **相关章节**：第十九章（Terminal Workbench、Projects 与会话分享）

### Thread
- **英文原名**：Thread
- **释义**：线程/会话，DeerFlow 中的一次完整对话实例。ThreadState 维护该会话的所有状态（消息、沙箱、记忆、产物等）。
- **相关章节**：第三章（架构）、第五章（Agent 核心）

### Tool
- **英文原名**：Tool
- **释义**：工具，DeerFlow 的原子操作单元。Tool 执行单一功能（如搜索、计算、文件读写），被 Skill 或 Agent 直接调用。
- **相关章节**：第二章（核心概念）、第六章（Skills & Tools）

---

## 术语关系图

```
┌─────────────────────────────────────────────────────────────┐
│                      DeerFlow 术语体系                      │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│   ┌──────────┐      ┌──────────┐      ┌──────────┐        │
│   │  Skill   │──────│   Tool   │◄─────│ Sandbox  │        │
│   │ (能力)   │      │ (原子)   │      │ (执行)   │        │
│   └────┬─────┘      └──────────┘      └──────────┘        │
│        │                                                   │
│        ▼                                                   │
│   ┌──────────┐      ┌──────────┐      ┌──────────┐        │
│   │ Sub-Agent│◄─────│  Agent   │──────│  Memory  │        │
│   │ (协作)   │      │ (核心)   │      │(DeerMem) │        │
│   └──────────┘      └────┬─────┘      └──────────┘        │
│                          │                                 │
│                          ▼                                 │
│                    ┌──────────┐                            │
│                    │ LangGraph│                            │
│                    │(编排核心)│                            │
│                    └────┬─────┘                            │
│                         │                                  │
│        ┌────────────────┼────────────────┐                │
│        ▼                ▼                ▼                │
│   ┌─────────┐    ┌─────────┐    ┌─────────┐              │
│   │  Node   │    │  Edge   │    │ Thread  │              │
│   │ (节点)  │    │ (边)    │    │ (会话)  │              │
│   └─────────┘    └─────────┘    └─────────┘              │
│                                                             │
│   ┌─────────────────────────────────────────────────────┐ │
│   │  横切关注点：Middleware / Checkpoint / HITL Approval │ │
│   ├─────────────────────────────────────────────────────┤ │
│   │  平台扩展生态：Plugins / IM / Scheduler / CUA /      │ │
│   │               Browser Live / TUI / Projects / Share  │ │
│   └─────────────────────────────────────────────────────┘ │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

---

## 快速索引

| 术语 | 章节 | 类别 |
|------|------|------|
| action_fingerprint | Ch13 | 审批安全 |
| Agent | Ch5, Ch7 | 核心概念 |
| Agentic Browser Control / Browser Live | Ch18 | 自动化生态 |
| BatchContinuations | Ch7, Appendix A | 子代理调度 |
| Capability Center | Ch18, Appendix A | 平台扩展 |
| Checkpoint | Ch13, Ch19 | 状态管理 |
| Composer Context Ring | Ch10, Appendix A | 前端交互 |
| Computer Use (CUA) | Ch18 | 自动化生态 |
| Context Engineering | Ch10 | 工程技术 |
| Conversation Sharing / Workspace Fork | Ch19 | 协作分享 |
| DeerMem | Ch9, Ch19, Appendix A | 记忆系统 |
| Edge | Ch5 | 工作流 |
| Human-in-the-Loop / HITL Approval | Ch13, Ch18 | 交互与安全 |
| IM Channels / Message Gateway | Appendix A | 多端接入 |
| MCP | Ch11, Appendix A | 协议标准 |
| Memory | Ch9, Appendix A | 核心概念 |
| Middleware | Ch5, Ch13, Ch18 | 横切逻辑 |
| Node | Ch5 | 工作流 |
| PluginContribution / deerflow_extension_api | Appendix A | 平台扩展 |
| Project Memory | Ch19 | 记忆与协作 |
| Sandbox | Ch8, Appendix A | 执行环境 |
| Scheduled Tasks | Appendix A | 自动化调度 |
| Skill | Ch2, Ch6, Ch12 | 核心概念 |
| Sub-Agent | Ch2, Ch7, Appendix A | 核心概念 |
| Terminal Workbench (TUI) | Ch19 | 多端接入 |
| Thread | Ch3, Ch5 | 会话管理 |
| Tool | Ch2, Ch6 | 核心概念 |
