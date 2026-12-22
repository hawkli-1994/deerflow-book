# 附录 A · 配置参考

## A.1 config.yaml 完整配置

```yaml
# DeerFlow 主配置文件
# 路径：项目根目录

config_version: "2.0"  # 配置版本，用于升级检测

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
# Summarization 配置
#========================================
summarization:
  # 摘要模型
  model: gpt-4
  # 触发阈值（tokens）
  threshold_tokens: 80000
  # 压缩比
  compression_ratio: 0.5
  # 保留最近 N 轮完整消息
  keep_recent_turns: 2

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
