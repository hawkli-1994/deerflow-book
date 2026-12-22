# 附录 A · 配置参考

## A.1 config.yaml 完整配置

```yaml
# DeerFlow 主配置文件（对齐 upstream 2.3.0-dev config.example.yaml）
# 路径：项目根目录（可通过 DEER_FLOW_CONFIG_PATH 覆盖）

config_version: 70  # 配置版本，用于 make config-upgrade 升级检测

# 运行时全局控制
log_level: info     # debug | info | warning | error
recursion_limit: 100
max_recursion_limit: 1000

token_usage:
  enabled: true

token_budget:
  enabled: false
  max_tokens: 200000
  max_input_tokens: null
  max_output_tokens: null
  warn_threshold: 0.8
  hard_stop_threshold: 1.0

#========================================
# 模型配置
#========================================
models:
  # 示例：OpenAI 模型
  - name: gpt-4                    # 内部标识
    display_name: GPT-4           # 显示名称
    use: langchain_openai:ChatOpenAI  # LangChain 类路径
    model: gpt-4                  # API 模型名
    api_key: $OPENAI_API_KEY     # API Key（环境变量引用）
    base_url: https://api.openai.com/v1  # 可选，自定义端点
    max_tokens: 4096              # 单次请求最大 tokens
    temperature: 0.7              # 采样温度
    
  # 示例：Anthropic 模型
  - name: claude-sonnet-4-6
    display_name: Claude Sonnet 4.6
    use: deerflow.models.claude_provider:ClaudeChatModel
    model: claude-sonnet-4-6
    api_key: $ANTHROPIC_API_KEY
    max_tokens: 4096
    supports_thinking: true      # 支持扩展思考
    supports_reasoning_effort: true

  # 示例：OpenRouter 模型
  - name: openrouter-gemini-2.5-flash
    display_name: Gemini 2.5 Flash (OpenRouter)
    use: langchain_openai:ChatOpenAI
    model: google/gemini-2.5-flash-preview
    api_key: $OPENAI_API_KEY
    base_url: https://openrouter.ai/api/v1
    
  # 示例：Codex CLI
  - name: gpt-5.4
    display_name: GPT-5.4 (Codex CLI)
    use: deerflow.models.openai_codex_provider:CodexChatModel
    model: gpt-5.4
    supports_thinking: true
    supports_reasoning_effort: true

#========================================
# 默认 Agent 配置
#========================================
agents:
  defaults:
    # 默认模型
    model:
      primary: claude-sonnet-4-6  # 主用模型
      fallbacks:                  # 备用模型列表
        - gpt-4
        - openrouter-gemini-2.5-flash
    
    # 工作目录
    workspace: ~/.deer-flow/workspace
    
    # 中间件配置
    middlewares:
      # 上下文压缩
      summarization:
        enabled: true
        threshold_tokens: 80000
        compression_ratio: 0.5
      
      # 任务跟踪（Plan 模式）
      todo_list:
        enabled: false  # 仅在 plan_mode 时启用
      
      # 沙箱配置
      sandbox:
        enabled: true
    
    # 并发限制
    max_concurrent_subagents: 4
    
    # 递归深度限制
    recursion_limit: 100

#========================================
# Sandbox 配置（SandboxConfig 顶层扁平字段）
#========================================
sandbox:
  # Provider 类路径（必填；Python Catalog 也支持 8 个短 ID，详见下方 8-Provider 速查表）
  # 默认：deerflow.sandbox.local:LocalSandboxProvider（仅工作区文件工具，不执行宿主机 Bash）
  # 隔离执行 Bash 请选用 AIO 或其他隔离型 Provider：
  use: deerflow.community.aio_sandbox:AioSandboxProvider
  # 容器镜像（AIO 推荐固定 semver 版本 1.11.0，避免冻结的 :latest）
  image: enterprise-public-cn-beijing.cr.volces.com/vefaas-public/all-in-one-sandbox:1.11.0
  # 容器基础端口（默认 8080）与容器名前缀（默认 deer-flow-sandbox）
  port: 8080
  container_prefix: deer-flow-sandbox
  # 并发容量上限与空闲超时（秒，默认 600；设为 0 禁用空闲回收）
  replicas: 3
  idle_timeout: 600
  # 复用前自动替换已崩溃的缓存容器（默认 true，startup-only）
  auto_restart: true
  # 投机预热（仅 AioSandboxProvider / VeFaaSSandboxProvider 生效，默认关闭）
  prewarm: false
  prewarm_max_concurrent: 1
  # 容量溢出策略（E2B 默认 wait，支持 wait | reject | burst；OpenSandbox 支持 wait 软上限与 reject 硬上限）
  overflow_policy: wait
  acquire_timeout: 30
  burst_limit: 0
  # 工具输出截断上限（字符数，0 表示禁用）与单条命令超时（秒，默认 600）
  bash_output_max_chars: 20000
  read_file_output_max_chars: 50000
  ls_output_max_chars: 20000
  bash_command_timeout: 600
  # 远程 K8s Provisioner 模式（非空 provisioner_url 即启用，无需嵌套 sandbox.provisioner 块）
  # provisioner_url: http://provisioner:8002
  # provisioner_api_key: $PROVISIONER_API_KEY
  # thread_data_mounts: true
  # 本地 Docker AIO 出站网络策略（open | isolated | allowlist；需 Docker Engine 28+）
  network:
    mode: open
    allow_domains: []
    approval: prompt
    temporary_grant_ttl: 300
    proxy_image: ghcr.io/bytedance/deer-flow-sandbox-network-proxy:latest
  # 多实例共享所有权（单实例可省略，默认为 memory；多 Worker 共享 AIO/E2B 必须设为 redis）
  # ownership:
  #   type: redis                    # memory | redis
  #   redis_mode: standalone         # standalone | cluster（仅启动期生效）
  #   redis_url: $DEER_FLOW_SANDBOX_OWNERSHIP_REDIS_URL
  #   # redis_cluster_nodes:         # cluster 模式可选发现种子节点
  #   #   - redis-1:6379
  #   renewal_interval_seconds: 30.0
  #   ttl_multiplier: 4.0
  #   key_prefix: deerflow:sandbox:owner
  # 自定义宿主机目录挂载（不可覆盖 /mnt/user-data、/mnt/acp-workspace、/mnt/skills 等保留前缀）
  # mounts:
  #   - host_path: /abs/path/on/host
  #     container_path: /mnt/shared
  #     read_only: true
  # 注入沙箱的环境变量（以 $ 开头的值在加载时解析自宿主机环境变量）
  # environment:
  #   AIO_BASH_MAX_SESSIONS: "50"

#========================================
# 社区工具配置
#========================================
community:
  # Tavily 搜索
  tavily:
    enabled: true
    api_key: $TAVILY_API_KEY
  
  # Jina AI 读取器
  jina_ai:
    enabled: true
    api_key: $JINA_API_KEY
  
  # Firecrawl 抓取
  firecrawl:
    enabled: false
    api_key: $FIRECRAWL_API_KEY

#========================================
# MCP Server 配置
#========================================
mcp_servers:
  - name: filesystem
    enabled: true
    command: ["npx", "-y", "@modelcontextprotocol/server-filesystem"]
    args: ["/tmp"]
    env: {}
  
  - name: github
    enabled: false
    command: ["npx", "-y", "@modelcontextprotocol/server-github"]
    env:
      GITHUB_PERSONAL_ACCESS_TOKEN: $GITHUB_TOKEN

#========================================
# 知识库能力（KnowledgeBaseConfig + RAGFlow / LightRAG 工具）
#========================================
# 通用能力开关（deerflow/config/knowledge_base_config.py + deerflow/knowledge/ 契约）；
# 具体 Provider 连接与检索参数配置在下方 tools[] 条目中。
knowledge_base:
  enabled: false
  scope_selection_enabled: false   # 仅 Custom Agent 对话且 Provider 为内置 RAGFlow 时生效

#========================================
# 工具与工具组配置（含知识库 Provider 与智能浏览器）
#========================================
tools:
  # RAGFlow 知识库检索（与 LightRAG 二选一，避免同名 knowledge_search 冲突）
  # - name: knowledge_search
  #   group: knowledge
  #   use: deerflow.community.ragflow.tools:knowledge_search_tool
  #   base_url: http://localhost:9380
  #   api_key: $RAGFLOW_API_KEY
  #   datasets:
  #     - 0123456789abcdef0123456789abcdef
  #   timeout: 30
  #   page_size: 8
  #   similarity_threshold: 0.2
  #   vector_similarity_weight: 0.3
  #   top_k: 256
  #   max_chars_per_chunk: 800
  #   max_total_chars: 8000
  # - name: list_knowledge_bases
  #   group: knowledge
  #   use: deerflow.community.ragflow.tools:list_knowledge_bases_tool

  # LightRAG 知识库检索（需 LightRAG v1.4.9+）
  # - name: knowledge_search
  #   group: knowledge
  #   use: deerflow.community.lightrag.tools:knowledge_search_tool
  #   base_url: http://localhost:9621
  #   api_key: $LIGHTRAG_API_KEY
  #   mode: mix                      # naive | local | global | hybrid | mix
  #   timeout: 30
  #   top_k: 60
  #   chunk_top_k: 8
  #   max_chars_per_chunk: 800
  #   max_total_chars: 8000

  # 智能浏览器控制（需 uv sync --extra browser && uv run playwright install chromium）
  # 启动参数与 SSRF 策略以 browser_navigate 为唯一规范来源，由全部 8 个 browser_* 工具共享
  # - name: browser_navigate
  #   group: browser
  #   use: deerflow.community.browser_automation.tools:browser_navigate_tool
  #   headless: true
  #   timeout_ms: 30000
  #   viewport_width: 1280
  #   viewport_height: 720
  #   allow_private_addresses: false # 同时作用于本地 DNS 固定 SOCKS5 代理
  #   # cdp_url: http://127.0.0.1:9222
  #   # allow_unguarded_cdp: false   # 使用 cdp_url 时必须显式设为 true

#========================================
# Subagent 运行时容量、委托配额与批处理
#========================================
# 进程级执行容量（restart-required；普通 task 与持久化批处理共享）
subagent_runtime:
  checkpoint_enabled: false        # 仅支持文件型 SQLite checkpoint
  max_running: 3                   # 单 Gateway 进程并发槽位（1–64）
  max_queued: 64                   # 等待槽位的最大排队数（0–10000）
  admission_policy: queue          # queue | reject
  queue_timeout_seconds: 300       # 排队等待超时（1–86400 秒）

subagents:
  timeout_seconds: 1800            # 内置子代理默认超时（秒）；自定义子代理默认 900
  # max_turns: null                # 可选全局覆盖；内置默认 general-purpose=150，bash=60
  max_total_per_run: 6             # 单次 Lead Run 允许的委托总数上限（1–50）
  # token_budget:                  # 默认自动启用：开启摘要时 1,000,000，未开启时 2,000,000
  #   enabled: true
  #   max_tokens: 2000000
  #   warn_threshold: 0.7
  agents:
    general-purpose:
      timeout_seconds: 1800
      max_turns: 150               # 内置默认值（GENERAL_PURPOSE_CONFIG.max_turns=150）
    bash:
      timeout_seconds: 300
      max_turns: 60

subagent_batches:
  enabled: false                   # 持久化原生子代理批处理（需 sqlite/postgres）
  poll_interval_seconds: 1
  lease_seconds: 120
  max_items_per_batch: 5000
  default_max_live_items: 100
  max_live_items_per_batch: 1000
  default_max_running_items: 3
  max_running_items_per_batch: 64
  max_attempts: 3
  max_result_chars: 100000
  result_preview_max_chars: 2000

#========================================
# Summarization 配置（SummarizationConfig）
#========================================
summarization:
  enabled: true
  # null 表示复用当前 Run 实际使用的模型（非 models[0]）；指定模型失败时自动回退
  model_name: null
  # 触发条件（任一满足即触发，支持 tokens / messages / fraction）
  trigger:
    - type: tokens
      value: 32000
    # - type: messages
    #   value: 50
    # - type: fraction             # 依赖摘要模型声明 context_window，范围 (0, 1]
    #   value: 0.8
  # 摘要后保留策略（默认保留最近 20 条消息，config.example.yaml 推荐 10）
  keep:
    type: messages
    value: 10
  # 单次摘要输入裁剪预算（tokens；模型默认 4000，example 推荐 15564；null 不裁剪）
  trim_tokens_to_summarize: 15564
  summary_prompt: null
  # 识别已加载 SKILL.md 并在压缩后持久化引用的工具名列表
  skill_file_read_tool_names:
    - read_file
    - read
    - view
    - cat

#========================================
# HITL 工具审批（HitlApprovalConfig）
#========================================
hitl_approval:
  enabled: false
  tools: []                        # 额外强制审查的工具（含默认放行的只读工具）
  default_mode: ask                # ask | auto | full
  allowed_modes: [ask, auto]       # 运维允许客户端选择的模式上限
  review_unknown_tools: true       # 审查未知工具、扩展工具与 MCP 工具
  allow_tools: []                  # 运维预放行工具（不可与 deny/always_ask 重叠）
  deny_tools: []                   # 任何模式下强制拒绝
  always_ask_tools: []             # 任何模式下强制人工审批（无人值守不可用）
  reviewer_model: null             # 独立审查模型；null 复用执行模型
  reviewer_timeout_seconds: 30
  reviewer_max_input_bytes: 65536
  max_payload_bytes: 524288
  child_approval_timeout_seconds: 300
  non_interactive: deny            # deny | allow
  max_actions: 32                  # 单批次审批最大工具调用数（0 禁用计数上限）

#========================================
# Computer Use 桌面自动化（ComputerUseConfig）
#========================================
computer_use:
  enabled: false
  backend: remote_cua              # remote_cua | local_cua_driver
  idle_timeout_seconds: 900        # 60–3600 秒
  lease:
    default_ttl_minutes: 15        # 1–60 分钟
    max_ttl_minutes: 60
  observation:
    max_frames: 2                  # 1–2 帧瞬态截图
    max_text_chars: 12000          # 1000–60000
    max_elements: 250              # 1–2000
    max_image_dimension: 1280      # 256–2048
  stream:
    enabled: true
    frame_interval_ms: 1000        # 200–5000
    max_image_dimension: 1280
  # remote:
  #   base_url: https://desktop.internal:3211
  #   token: $CUA_ENV_TOKEN
  #   timeout_seconds: 30
  #   allow_insecure_http: false
  # local_driver:
  #   allow_agent_install: false
  #   apps:
  #     - bundle_id: com.apple.TextEdit
  # secrets:
  #   crm_password: CRM_DESKTOP_PASSWORD  # 裸环境变量名，严禁写 $VAR

#========================================
# Projects 工作区与文档架（ProjectsConfig）
#========================================
projects:
  instructions_max_bytes: 8192     # UTF-8 字节硬上限（256–262144，超限 422）
  shelf_index_max_entries: 50      # <documents> 索引最大条目数（1–500）
  shelf_index_max_bytes: 4096      # <documents> 索引最大 UTF-8 字节数（512–65536）
  trash_retention_days: 30         # 回收站保留天数（1–3650）
  summaries_enabled: true          # 新上传/晋升文档自动单行摘要
  summary_max_bytes: 256           # 64–1024
  summary_concurrency: 2           # 1–16
  summary_queue_size: 32           # 1–256
  summary_timeout_seconds: 60      # 5–300
  search_max_chars_per_document: 1000000
  search_max_total_chars: 8000000

#========================================
# Scheduled Tasks 定时任务调度器（SchedulerConfig）
#========================================
scheduler:
  enabled: false
  tool_enabled: false              # 向授权对话暴露定时任务工具
  multi_instance: false            # 多 Gateway 实例租约恢复
  poll_interval_seconds: 5         # 扫描与 IM 通知投递周期（1–300）
  lease_seconds: 120               # 任务认领租约（5–3600）
  max_concurrent_runs: 3           # 全局并发定时运行上限（1–32）
  max_concurrent_runs_per_user: 2  # 单用户公平并发上限（0=不限，最大 32）
  queue_timeout_seconds: 3600      # 队列最大等待时间（60–604800）
  min_once_delay_seconds: 60       # once/interval 最小间隔（1–86400）
  recursion_limit: 1000            # 定时任务 LangGraph 步数上限

#========================================
# IM Channels 与用户绑定（channel_connections / channels）
#========================================
# channel_connections:
#   enabled: false
#   require_bound_identity: true   # 拒绝未绑定身份的外部 IM 用户创建会话
#   notification_locale: en-US     # en-US | zh-CN
#   telegram: { enabled: false, bot_username: $TELEGRAM_BOT_USERNAME }
#   slack:    { enabled: false }
#   feishu:   { enabled: false }
#   dingtalk: { enabled: false }
#   wechat:   { enabled: false }
#   wecom:    { enabled: false }
#   buzz:     { enabled: false }
#   qq:       { enabled: false }

# channels:
#   langgraph_url: http://localhost:8001/api
#   gateway_url: http://localhost:8001
#   inbound_queue_maxsize: 1000
#   max_concurrency: 5
#   shutdown_grace_period_seconds: 3
#   leader_lease:                  # 多实例主备租约（ChannelLeaderLeaseConfig）
#     enabled: auto                # auto | true | false
#     lease_seconds: 30
#     grace_seconds: 10

#========================================
# 全栈插件（plugins，独立于 extensions_config.json）
#========================================
# plugins:
#   - name: workspace-search
#     package: deerflow-extension-workspace-search
#     use: deerflow_workspace_search:install
#     table_prefix: extension_workspace_search_
#     enabled: true
#     required: false
#     # host_access:
#     #   model_invocation:
#     #     roles: { default: my-configured-model }
#     #     max_concurrency: 2
#     #     timeout_seconds: 60
#     config: {}

#========================================
# 部署拓扑（DeploymentConfig）
#========================================
deployment:
  multi_instance: false            # true 时强制要求 postgres + db run_events + redis bridge 等

#========================================
# Guardrails 配置（可选）
#========================================
guardrails:
  enabled: false
  # 内置 Allowlist Provider（无需额外依赖）
  provider:
    type: allowlist  # 或 "oap"（需安装 aport-agent-guardrails）
    # allowlist 类型配置
    allowlist:
      # 允许的域名
      allowed_domains:
        - example.com
        - trusted-site.io
      # 允许的 IP
      allowed_ips:
        - 10.0.0.0/8
        - 192.168.0.0/16

#========================================
# LangSmith 链路追踪（可选）
#========================================
langsmith:
  enabled: false
  api_key: $LANGCHAIN_API_KEY
  project: deer-flow  # 项目名称
  # 可选：过滤追踪内容
  tracing:
    sandbox: false  # 是否追踪沙箱执行
```

### 内置 Sandbox Provider 速查表（`sandbox.use`）

> **说明**：`sandbox.allow_host_bash` 已弃用并被 `LocalSandboxProvider` 忽略；需要执行 Bash 时请从下表选择隔离型 Provider。Docker Compose 启动器与部分辅助脚本在 Phase 1 仍要求填写完整 `pkg.mod:Class` 类路径。

| 短 ID | 规范 `sandbox.use` 类路径 | 隔离 Bash | 预热 (`prewarm`) | 说明 |
|-------|---------------------------|-----------|------------------|------|
| `local` | `deerflow.sandbox.local:LocalSandboxProvider` | 否 | 否 | 仅工作区文件工具，不执行宿主机 Shell |
| `aio` | `deerflow.community.aio_sandbox:AioSandboxProvider` | 是 | 是 | Docker / Apple Container 或 K8s Provisioner |
| `vefaas` | `deerflow.community.vefaas_sandbox:VeFaaSSandboxProvider` | 是 | 是 | BytePlus veFaaS 无服务器云端 AIO 沙箱 |
| `opensandbox` | `deerflow.community.opensandbox:OpenSandboxProvider` | 是 | 否 | OpenSandbox 远程/K8s 沙箱 |
| `e2b` | `deerflow.community.e2b_sandbox:E2BSandboxProvider` | 是 | 否 | E2B 云端微虚拟机（支持 `wait`/`reject`/`burst`） |
| `boxlite` | `deerflow.community.boxlite:BoxliteProvider` | 是 | 否 | BoxLite OCI 轻量微虚拟机 |
| `boxd` | `deerflow.community.boxd_sandbox:BoxdSandboxProvider` | 是 | 否 | boxd 托管隔离虚拟机 |
| `tenki` | `deerflow.community.tenki:TenkiSandboxProvider` | 是 | 否 | Tenki 云端沙箱（SDK 1.4.0+） |

## A.2 extensions_config.json 完整配置

```json
{
  "mcp_servers": [
    {
      "name": "filesystem",
      "command": ["npx", "-y", "@modelcontextprotocol/server-filesystem"],
      "args": ["/tmp"],
      "env": {},
      "enabled": true
    },
    {
      "name": "github",
      "command": ["npx", "-y", "@modelcontextprotocol/server-github"],
      "args": [],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "$GITHUB_TOKEN"
      },
      "enabled": false
    }
  ],
  "skills": {
    "deer-flow-skills/recursive-summarizer": {
      "enabled": true,
      "config": {
        "max_tokens": 2000
      }
    },
    "deer-flow-skills/quick-searcher": {
      "enabled": true
    },
    "deer-flow-skills/in-depth-researcher": {
      "enabled": true,
      "config": {
        "max_iterations": 5
      }
    }
  }
}
```

## A.3 环境变量参考

```bash
#========================================
# 必需的环境变量
#========================================

# OpenAI API
OPENAI_API_KEY=sk-...

#========================================
# 可选的环境变量
#========================================

# Anthropic API (Claude)
ANTHROPIC_API_KEY=sk-ant-...

# Tavily Search
TAVILY_API_KEY=tvly-...

# Jina AI Reader
JINA_API_KEY=...

# Firecrawl
FIRECRAWL_API_KEY=...

# GitHub Token
GITHUB_TOKEN=ghp_...

# LangChain (for tracing)
LANGCHAIN_API_KEY=...
LANGCHAIN_PROJECT=deer-flow
LANGCHAIN_TRACING_V2=true

#========================================
# DeerFlow 特定配置
#========================================

# 配置文件路径
DEER_FLOW_CONFIG_PATH=/path/to/config.yaml
DEER_FLOW_EXTENSIONS_CONFIG_PATH=/path/to/extensions_config.json

# 日志级别
DEER_FLOW_LOG_LEVEL=info

# 开发模式
DEER_FLOW_DEV=true
```

## A.4 Docker 环境变量

```bash
# Docker Compose 环境变量文件 (.env)

#======== 基础配置 ========
COMPOSE_PROJECT_NAME=deer-flow

#======== API Keys ========
OPENAI_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...

#======== 可选服务 ========
TAVILY_API_KEY=tvly-...
JINA_API_KEY=...

#======== 飞书配置 ========
FEISHU_APP_ID=cli_xxx
FEISHU_APP_SECRET=xxx

#======== Slack 配置 ========
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...

#======== Telegram 配置 ========
TELEGRAM_BOT_TOKEN=123456:ABC...

#======== LangSmith ========
LANGCHAIN_API_KEY=...
```

## A.5 配置版本升级

DeerFlow 支持配置自动升级：

```bash
# 升级配置文件
make config-upgrade

# 将会：
# 1. 读取当前 config.yaml
# 2. 与 config.example.yaml 对比
# 3. 合并新增的字段
# 4. 保留原有配置
```

## A.6 企业级扩展配置

DeerFlow 2.3 的内置 Memory 采用可插拔 `MemoryManager` 架构，顶层仅保留宿主共享字段（`MemoryConfig`），后端私有参数统一置于 `memory.backend_config`。默认后端 `deermem`（DeerMem v2）使用目录型 `storage_path`、`memory.json` 全局摘要、`agents/{agent_name}/facts/` 分片 Markdown 事实与默认 SQLite FTS5/BM25 词法索引；它不包含外部 Embedding 模型或向量数据库配置。

```yaml
memory:
  # 宿主共享字段（MemoryConfig）
  enabled: true
  mode: middleware                       # middleware（默认）| tool（需后端支持 search()）
  injection_enabled: true
  shutdown_flush_timeout_seconds: 30.0   # 优雅停机排空预算（1.0–300.0 秒）
  manager_class: deermem                 # deermem | noop | openviking | mem0 | honcho 或 pkg.mod:Cls
  prescreen:
    mode: "off"                          # off | shadow | enforce
  signal_classification:
    mode: "off"                          # off | shadow | hints
    combine: auto                        # auto | always | never

  # 后端私有字段（DeerMemConfig）
  backend_config:
    storage_path: ""                     # 空值 = runtime_home；非空必须为数据根目录（不可填 memory.json 文件）
    storage_class: file                  # file | markdown | 自定义 MemoryStorage 类路径
    retrieval_adapter: fts5              # fts5（默认）| ""（禁用，回退子串匹配）
    retrieval_index_path: ""             # 空值 = {storage_path}/.retrieval；多实例应指向本地磁盘
    retrieval_relevance_enabled: false   # true 启用 IDF 词法相关性排序
    debounce_seconds: 30
    max_wait_seconds: 300
    max_facts: 100
    fact_confidence_threshold: 0.7
    fact_eviction_policy: confidence     # confidence | hybrid-v1
    fact_dedup_enabled: false
    max_injection_tokens: 2000
    token_counting: tiktoken             # tiktoken | char
    guaranteed_categories:
      - correction
    guaranteed_token_budget: 500
    staleness_review_enabled: true
    staleness_age_days: 90
    staleness_protected_categories:
      - correction
    consolidation_enabled: false
```

企业知识库、向量检索和图谱检索应作为外部 RAG 服务接入，不应与内置 Memory 的用户摘要/分片事实混为同一层。

```yaml
# 企业级配置扩展

enterprise:
  # 多租户配置
  multi_tenant:
    enabled: true
    isolation_mode: strict
    default_plan: standard
  
  # RBAC 配置
  rbac:
    enabled: true
    default_role: member
    role_hierarchy:
      - tenant_admin
      - project_manager
      - member
      - viewer
      - external
  
  # 审计配置
  audit:
    enabled: true
    storage:
      type: s3
      bucket: enterprise-audit
    retention_days: 2555
  
  # 企业知识库：外部 RAG 服务，不是内置 Memory
  knowledge_base:
    enabled: true
    providers:
      - type: vector
        endpoint: http://kb-search:8080
      - type: graph
        endpoint: http://kb-graph:8080
  
  # Sandbox 企业增强
  sandbox:
    audit_commands: true
    resource_quotas:
      standard:
        cpu_limit: "2"
        memory_limit: "4Gi"
      premium:
        cpu_limit: "8"
        memory_limit: "16Gi"
```
