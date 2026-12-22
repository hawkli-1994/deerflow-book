# 第六章 · Skills 与 Tools：能力扩展机制

> **本章目标**：
> 1. 区分 Skill 与 Tool 的概念层次，掌握以 `SKILL.md` 为核心的 Markdown 运行时技能包架构
> 2. 理解渐进式加载与仅启用 `/mnt/skills` 投影（`SkillProjectionPaths`）的隔离机制
> 3. 掌握两阶段安全扫描（`SkillScan` + LLM 审查）、`.skill` 安全安装器与 Skill Evolution（`HostSkillMutationService`）

## 6.1 概念区分：Skill vs Tool

在 DeerFlow 中，**Tool** 和 **Skill** 处于两个截然不同的抽象层级：

| 概念 | 层次 | 实现形态 | 说明 |
|------|------|----------|------|
| **Tool** | 原子操作 | LangChain `BaseTool`（沙箱、内置、社区、MCP 工具） | 单一可执行函数调用，例如搜索、读写文件、执行 Shell 命令、调用外部 MCP 接口 |
| **Skill** | 复合能力包 | Markdown `SKILL.md` + 支持文件目录（`references/`、`templates/`、`scripts/`、`assets/`） | 以领域知识、工作流指令、工具约束和辅助脚本组成的声明式运行时能力包，由 Agent 按需读取并编排各类 Tool 完成复杂任务 |

```
┌─────────────────────────────────────────────────────────────────┐
│                    Skill 运行时能力包（SKILL.md）                 │
│  ┌───────────────────────────────────────────────────────────┐  │
│  │  YAML Frontmatter (ALLOWED_FRONTMATTER_PROPERTIES)        │  │
│  │    name / description / allowed-tools / required-secrets  │  │
│  ├───────────────────────────────────────────────────────────┤  │
│  │  Markdown 工作流指令 + 领域规范                             │  │
│  │    指导 Agent 组合调用 Sandbox / Builtin / Community / MCP │  │
│  ├───────────────────────────────────────────────────────────┤  │
│  │  支持文件：references/  templates/  scripts/  assets/      │  │
│  └───────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
```

与传统的“代码插件注册新工具”思路不同，DeerFlow 的 Skill 并不是动态注册 Python 类的插件，而是**基于文件系统的 Markdown 技能包**：通过受控投影挂载到沙箱的 `/mnt/skills` 目录，在任务需要时由 Agent 渐进式加载其 `SKILL.md` 并执行相应工作流。

## 6.2 内置 Tools

DeerFlow 的原子工具按来源分为四类：Sandbox Tools、Builtin Tools、Community Tools 以及 MCP Tools（详见第十一章）。

### 6.2.1 Sandbox Tools

运行在隔离沙箱内的文件系统与命令执行工具：

| 工具 | 功能 | 示例 |
|------|------|------|
| `bash` | 执行 Shell 命令 | `bash(command="ls -la /mnt/user-data/workspace")` |
| `ls` | 目录列表 | `ls(path="/mnt/user-data")` |
| `read_file` | 读取文件内容 | `read_file(path="/mnt/skills/public/deep-research/SKILL.md")` |
| `write_file` | 写入文件 | `write_file(path="/mnt/user-data/outputs/result.md", content="...")` |
| `str_replace` | 精确替换文件内容 | `str_replace(path="script.py", old_str="...", new_str="...")` |

### 6.2.2 Builtin Tools

由 DeerFlow Harness 原生提供、直接与运行时交互的工具：

| 工具 | 功能 |
|------|------|
| `present_files` | 向用户展示 `/mnt/user-data/outputs/` 中生成的产物文件 |
| `ask_clarification` | 在需求不明确时暂停并向用户发起澄清询问 |
| `view_image` | 查看图片内容（多模态视觉理解） |
| `skill_manage` | 在对话中创建、演化和管理当前用户的自定义 Skill（见 6.7.2 节） |

### 6.2.3 Community Tools

来自社区生态的搜索与网页采集工具，可通过 `config.yaml` 按需配置：

| 工具 | 来源 | 功能 |
|------|------|------|
| `web_search` | Tavily / InfoQuest 等 | 互联网搜索与实时信息检索 |
| `web_fetch` | Jina Reader / Firecrawl / InfoQuest 等 | 网页正文抓取与 Markdown 转换 |
| `image_search` | 图片搜索引擎 | 搜索相关图片素材 |

## 6.3 Skills 系统架构

DeerFlow 的 Skills 核心实现位于 `backend/packages/harness/deerflow/skills/`，涵盖 Frontmatter 解析、目录发现、启用状态管理、`/mnt/skills` 投影、两阶段安全扫描、`.skill` 安装器以及 Skill Evolution 变更服务。

### 6.3.1 Skill 目录结构与分类（`SkillCategory`）

每个 Skill 是一个包含 `SKILL.md` 的独立目录，允许携带以下受控支持子目录：

```
skills/custom/market-researcher/
├── SKILL.md           # 必需：YAML Frontmatter + Markdown 工作流指令
├── references/        # 可选：参考资料、行业规范文档
├── templates/         # 可选：Markdown / HTML / JSON 报告模板
├── scripts/           # 可选：可在沙箱中执行的辅助脚本
└── assets/            # 可选：图片、字体、图标等静态资源
```

在 `backend/packages/harness/deerflow/skills/types.py` 中，DeerFlow 通过 `SkillCategory` 枚举将所有 Skill 划分为四种来源类别，并映射到沙箱中的 `/mnt/skills/<category>/` 路径：

```python
# backend/packages/harness/deerflow/skills/types.py

class SkillCategory(StrEnum):
    PUBLIC = "public"             # 平台内置技能，只读
    CUSTOM = "custom"             # 用户自定义技能，可编辑/删除
    INTEGRATION = "integrations"  # 托管第三方集成技能，只读
    LEGACY = "legacy"             # 用户隔离迁移前的全局自定义技能，只读
```

| 类别 | 枚举值 | 沙箱挂载前缀 | 可编辑性 | 说明 |
|------|--------|--------------|----------|------|
| `PUBLIC` | `public` | `/mnt/skills/public/<path>/` | 只读 | 随 DeerFlow 发布的官方内置技能 |
| `CUSTOM` | `custom` | `/mnt/skills/custom/<path>/` | 读写 | 用户隔离的自定义技能，支持安装与演化 |
| `INTEGRATION` | `integrations` | `/mnt/skills/integrations/<path>/` | 只读 | 平台托管的第三方集成技能 |
| `LEGACY` | `legacy` | `/mnt/skills/legacy/<path>/` | 只读 | 迁移前遗留的全局自定义技能 |

每个解析后的 `Skill` 数据对象（`frozen=True`）提供 `get_container_path()` 与 `get_container_file_path()` 方法，将宿主机路径映射为容器内统一路径（默认前缀 `DEFAULT_SKILLS_CONTAINER_PATH = "/mnt/skills"`）。

### 6.3.2 `SKILL.md` Frontmatter 规范与确定性解析

`backend/packages/harness/deerflow/skills/frontmatter.py` 是 DeerFlow 运行时解析器、安装期校验器与审查引擎共享的唯一 Schema 来源。其中定义了严格的白名单集合 `ALLOWED_FRONTMATTER_PROPERTIES`：

```python
# backend/packages/harness/deerflow/skills/frontmatter.py

ALLOWED_FRONTMATTER_PROPERTIES = {
    "name",
    "description",
    "license",
    "allowed-tools",
    "argument-hint",
    "required-secrets",
    "secrets-autonomous",
    "metadata",
    "compatibility",
    "version",
    "author",
}
```

**字段说明：**

| 字段 | 必填 | 类型 | 说明 |
|------|------|------|------|
| `name` | ✅ | string | 技能唯一标识，必须为 hyphen-case（仅小写字母、数字和连字符，长度 ≤ 64） |
| `description` | ✅ | string | 技能用途与触发条件描述（非空，不可包含 `<` 或 `>`，长度 ≤ 1024） |
| `license` | ❌ | string | 开源协议标识（如 `MIT`、`Apache-2.0`） |
| `allowed-tools` | ❌ | string \| list[string] | 允许该技能使用的工具白名单，支持空格分隔字符串或 YAML 列表；便携别名（如 `Bash`、`Read`、`Write`、`Edit`）会自动标准化为 DeerFlow 运行时工具名（`bash`、`read_file`、`write_file`、`str_replace`） |
| `argument-hint` | ❌ | string | 显式 `/skill-name` 调用时的参数提示文本 |
| `required-secrets` | ❌ | list[string \| object] | 技能声明所需的请求级环境变量密钥（`SecretRequirement(name, optional)`） |
| `secrets-autonomous` | ❌ | boolean | 默认 `true`；设为 `false` 时，仅允许在用户显式 `/skill-name` 激活时注入密钥，阻止模型自主加载时绑定密钥 |
| `metadata` | ❌ | object | 扩展元数据（如 `tags`、维护者信息等） |
| `compatibility` | ❌ | string | 兼容性说明 |
| `version` | ❌ | string | 语义化版本号（如 `1.0.0`） |
| `author` | ❌ | string | 作者或团队名称 |

**合法的 `SKILL.md` 示例：**

````markdown
---
name: market-researcher
description: 面向行业趋势分析、竞品调研与结构化市场研究报告生成的专业技能。
version: 1.0.0
author: deer-flow
license: MIT
compatibility: ">=2.0.0"
allowed-tools:
  - web_search
  - web_fetch
  - read_file
  - write_file
  - present_files
metadata:
  tags:
    - research
    - market
    - analysis
---

# Market Researcher Skill

## 何时使用

当用户需要开展多维度市场调研、行业格局梳理或竞品对比并交付结构化报告时加载本技能。

## 工作流

1. 明确调研目标、时间范围与核心问题维度。
2. 使用 `web_search` 进行广度探索，并使用 `web_fetch` 精读关键一手来源。
3. 结合 `templates/` 中的报告结构模板整理数据与引用来源。
4. 将最终 Markdown 报告写入 `/mnt/user-data/outputs/market-report.md`，并调用 `present_files` 交付。
````

在解析层面，`frontmatter.py` 与 `parser.py` 引入了两项关键安全设计：

1. **防重复键攻击（`_UniqueKeySafeLoader`）**：继承 `yaml.SafeLoader`，在构建映射与展开 YAML merge key（`<<`）之前校验所有显式键的唯一性，杜绝通过重复键绕过安全审查的隐患。
2. **便携工具别名映射与安全默认值（`parser.py`）**：`parse_allowed_tools()` 将 Agent Skills 标准的便携名称（如 `Bash` → `bash`、`Read` → `read_file`、`Edit` → `str_replace`、`WebSearch` → `web_search`、`WebFetch` → `web_fetch`）归一化为 DeerFlow 工具名；`parse_secrets_autonomous()` 在遇到非布尔异常值时默认 fail-closed 为 `False`。

### 6.3.3 `SkillStorage` 发现与启用状态管理

DeerFlow 不使用集中式内存插件注册表，而是由抽象基类 `SkillStorage`（`backend/packages/harness/deerflow/skills/storage/skill_storage.py`）提供统一的模板方法：

1. **目录遍历（`walk_skill_directories`）**：遍历 `public/`、`custom/`、`integrations/`、`legacy/` 目录，追踪符号链接祖先防止环路，并在发现 `SKILL.md` 后停止向该技能包内部继续递归（避免把测试夹具或嵌套示例中的 `SKILL.md` 当成独立技能）。
2. **解析与诊断（`parse_skill_file`）**：对每个 `SKILL.md` 调用 `parse_skill_file()` 构造不可变的 `Skill` 实例，同时收集 YAML 语法错误等结构化诊断信息（`SkillLoadDiagnostic`）。
3. **启用状态叠加**：全局默认启用状态由 `extensions_config.json` 的 `skills` 映射控制（`SkillStateConfig(enabled=True/False)`），用户级自定义技能状态与全局默认取交集，决定最终运行时可见性。

## 6.4 渐进式 Skill 加载与 `/mnt/skills` 投影

> **💡 最佳实践**：渐进式加载的核心在于“元数据常驻、正文按需”。为每个 Skill 编写精准且无歧义的 `description`，直接决定 Agent 在上下文精简的前提下能否准确触发该技能。

### 6.4.1 渐进式上下文加载与 `/skill-name` 显式激活

如果将几十个 Skill 的完整 `SKILL.md` 全部塞入系统提示词，不仅会消耗大量 Token，还会严重稀释模型注意力。DeerFlow 采用两层加载机制：

```
任务开始 → System Prompt 仅注入已启用 Skills 的摘要清单
            （name + description + /mnt/skills/<category>/<name>/SKILL.md）
                │
                ├── 自动触发：Agent 判断任务匹配某个 Skill
                │             → 调用 read_file 读取完整 SKILL.md 与支持文件
                │
                └── 显式触发：用户输入 "/deep-research 分析 LangGraph 架构"
                              → slash.py 解析并直接绑定该 Skill 的容器路径
```

显式激活由 `backend/packages/harness/deerflow/skills/slash.py` 实现：

- **语法规范**：严格匹配 `^/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+|$)`，即 `/skill-name <任务内容>`。
- **保留命令隔离**：`RESERVED_SLASH_SKILL_NAMES`（`agent`、`bootstrap`、`context`、`goal`、`help`、`memory`、`model`、`models`、`new`、`status`）由对话控制层保留，不会被误判为 Skill 调用。
- **白名单与启用校验**：`resolve_slash_skill()` 会核对目标技能是否处于 `enabled=True` 且位于当前允许集合 `available_skills` 内，解析成功后返回 `ResolvedSlashSkill(skill, remaining_text, container_file_path)`。

### 6.4.2 仅启用投影（Enabled-Only `/mnt/skills` Projections）

如果直接把宿主机完整的 `skills/` 目录挂载给沙箱，Agent 或用户脚本即使在系统提示词中看不到已禁用的 Skill，依然可以通过 `bash` 或 `ls` 读到宿主机上的禁用技能甚至篡改源文件。

为此，`backend/packages/harness/deerflow/skills/projection.py` 实现了**仅启用投影机制**，通过 `SkillProjectionPaths` 为沙箱物化一份干净的、仅包含已启用技能的视图树：

```python
# backend/packages/harness/deerflow/skills/projection.py

@dataclass(frozen=True)
class SkillProjectionPaths:
    """Stable category roots mounted or uploaded by sandbox providers."""

    public: Path
    custom: Path
    legacy: Path
    integrations: Path
```

`projection.py` 的核心工程保障包括：

1. **强制深拷贝，禁止硬链接（`_copy_into_view`）**：使用 `shutil.copy2` 复制文件而非创建硬链接。因为 `LocalSandbox` 的 `bash` 命令并不受只读路径映射拦截，如果共享 inode，沙箱内写入会直接污染宿主机权威技能文件。
2. **符号链接边界校验（`_validate_projected_skill_symlinks`）**：在策略隔离的线程投影（`ensure_thread_skill_projection`）中，拒绝任何绝对路径符号链接或解析后逃逸出技能包根目录的相对符号链接，防止通过符号链接读取被禁用或被策略排除的技能。
3. **跨进程并发锁（`_projection_lock`）**：结合进程内可重入锁（`threading.RLock`）与 POSIX `fcntl.flock`（Windows 下为 `msvcrt.locking`）文件锁，序列化多 Worker 并发重建，避免活挂载点在同步过程中出现半成品状态。
4. **签名清单校验（`.projection-manifest.json`）**：
   - 共享视图（`public` / `user`）通过 `_source_signature()` 对源目录树元数据（inode、mode、size、mtime_ns）以及 `extensions_config.json` / 用户技能状态做 SHA-256 摘要，并记录 `view_signature`。
   - 线程策略视图（`ensure_thread_skill_projection`）采用 `_thread_view_signature()` 对投影文件的真实字节内容做 SHA-256 校验，既兼容 NFS 等共享存储的元数据延迟，也能在下次获取沙箱时自动修复被沙箱内命令篡改过的投影文件。
5. **Fail-Closed 重建策略**：`_rebuild_thread_locked()` 在切换 Agent 策略白名单（`allowed_skills`）时，先清空四个稳定挂载根目录再写入新允许的技能，确保并发读取者永远不会看到已被策略撤销的技能。

## 6.5 两阶段 Skills 安全扫描

DeerFlow 在 Skill 安装与运行时写入之前执行**两阶段安全扫描（Two-Stage Security Scanning）**，先进行确定性离线静态检测，再将静态发现作为上下文输入 LLM 进行深度语义审查。

```
Skill 包 / 变更内容
        │
        ▼
┌──────────────────────────────────────────────────────────┐
│ 阶段一：SkillScan 确定性静态扫描                           │
│ (skills/skillscan/orchestrator.py)                       │
│  • 归档预检 (scan_archive_preflight)                      │
│  • 目录/AST/正则静态规则 (enforce_static_scan)             │
│  • 任一 CRITICAL 发现 → 直接阻断（StaticScanBlockedError） │
└───────────────────────────┬──────────────────────────────┘
                            │ 通过（附带 HIGH/MEDIUM/LOW findings）
                            ▼
┌──────────────────────────────────────────────────────────┐
│ 阶段二：LLM 语义安全审查                                   │
│ (skills/security_scanner.py :: scan_skill_content)       │
│  • 将 static_findings 格式化注入审查 Prompt               │
│  • 综合评估 Prompt 注入、越权、数据外泄、危险脚本           │
│  • 输出严格 JSON：allow / warn / block                    │
└───────────────────────────┬──────────────────────────────┘
                            │
                 ┌──────────┴──────────┬──────────┐
                 ▼                     ▼          ▼
               allow                 warn       block
```

### 6.5.1 阶段一：确定性离线 `SkillScan`

实现位于 `backend/packages/harness/deerflow/skills/skillscan/orchestrator.py`（兼容导出在 `security_static_scanner.py`）。`scan_archive_preflight()` 和 `scan_skill_dir()` 都是无副作用的纯同步函数，异步调用方通过 `asyncio.to_thread()` 将其卸载到线程池执行。

内置规则覆盖六大风险域，策略简洁明确：**任何 `CRITICAL` 级别发现直接阻断，其余级别（`HIGH` / `MEDIUM` / `LOW`）作为上下文传递给阶段二**：

| 规则类别 | 典型 `rule_id` 示例 | 严重级别 | 检测目标 |
|----------|---------------------|----------|----------|
| 包结构安全 | `package-path-traversal`、`package-absolute-path`、`package-ads-stream-name`、`package-nested-skill-md`、`package-executable-binary` | `CRITICAL` | 路径遍历、绝对路径、Windows NTFS ADS 冒号流、嵌套 `SKILL.md`、ELF/PE/Mach-O 二进制 |
| 密钥泄露 | `secret-private-key`、`secret-cloud-token`、`secret-env-assignment` | `CRITICAL` / `HIGH` | 硬编码私钥、云平台/API Token、敏感环境变量赋值 |
| 声明风险 | `declaration-prompt-override`、`declaration-sensitive-capability`、`declaration-sensitive-path` | `HIGH` | `SKILL.md` 中的提示词覆盖指令、敏感能力或宿主机凭据路径引用 |
| Python 代码 | `python-dynamic-exec`、`python-shell-exec`、`python-sensitive-exfil`、`python-env-dump-exfil`、`python-reverse-shell` | `CRITICAL` | `eval`/`exec`、`shell=True`、读取敏感路径并外发网络、反弹 Shell |
| Shell 脚本 | `shell-reverse-shell`、`shell-sensitive-exfil`、`shell-curl-pipe-shell`、`shell-destructive-command` | `CRITICAL` / `HIGH` | 反弹 Shell、`curl \| sh`、敏感数据外传、破坏性命令 |
| 网络与资源 | `network-cloud-metadata`、`resource-fork-bomb`、`network-cleartext-http` | `CRITICAL` / `MEDIUM` | 云元数据地址（`169.254.169.254`）、Fork 炸弹、明文 HTTP |

### 6.5.2 阶段二：LLM 语义审查（`scan_skill_content`）

实现位于 `backend/packages/harness/deerflow/skills/security_scanner.py`。阶段一产生的 `static_findings` 会通过 `_format_static_findings_context()` 格式化为结构化证据列表，连同文件路径（`location`）和是否可执行标记（`executable`）一起送入审核模型：

```python
# backend/packages/harness/deerflow/skills/security_scanner.py

@dataclass(slots=True)
class ScanResult:
    decision: str   # "allow" | "warn" | "block"
    reason: str
    available: bool = True


async def scan_skill_content(
    content: str,
    *,
    executable: bool = False,
    location: str = SKILL_MD_FILE,
    app_config: AppConfig | None = None,
    static_findings: list[dict[str, Any]] | None = None,
    attach_tracing: bool = True,
    redact_diagnostics: bool = False,
) -> ScanResult:
    """Screen skill content before it is written to disk."""
    prompt = (
        f"Location: {location}\n"
        f"Executable: {str(executable).lower()}\n"
        f"Deterministic SkillScan findings:\n"
        f"{_format_static_findings_context(static_findings or [])}\n\n"
        f"Review this content:\n-----\n{content}\n-----"
    )
    ...
```

**回退与 Fail-Closed 保护机制：**

- 如果审核模型返回无法解析的非 JSON 输出，直接返回 `ScanResult("block", ..., available=False)`。
- 如果审核模型调用失败（网络异常或未配置模型）：
  - 对于可执行脚本（`executable=True`），**强制 `block`**，绝不放行。
  - 对于非可执行文本，根据 `config.skill_evolution.security_fail_closed`（默认 `True`）决定：开启时 `block`，显式关闭时降级为 `warn` 并记录告警。
- 在安装器中（`skills/installer.py`），对于可执行文件（`executable=True`），只有 `decision == "allow"` 才能通过；`warn` 同样会被拒绝。

## 6.6 `.skill` 存档安全安装器

DeerFlow 支持将 Skill 打包为 `.skill` 压缩包（标准 ZIP 格式）并通过 `backend/packages/harness/deerflow/skills/installer.py` 进行安全安装。

### 6.6.1 解压与安装安全防护

`safe_extract_skill_archive()` 在向临时目录写入任何字节之前，会先对归档中所有成员执行全量预校验，杜绝部分解压残留：

1. **成员数量与总大小上限**：默认最多 `max_entries = 4096` 个成员、最大解压总大小 `max_total_size = 512 MB`，防御高压缩比或海量小文件类型的 Zip Bomb。
2. **路径穿越与 Windows ADS 防护（`is_unsafe_zip_member`）**：拒绝绝对路径、`..` 父目录穿越、超长路径/超深目录（`_MAX_MEMBER_DEPTH = 33`），以及包含冒号 `:` 的成员名（防止 Windows NTFS Alternate Data Streams 绕过目录遍历扫描）。
3. **符号链接与可执行二进制拦截**：跳过归档内的符号链接条目（`is_symlink_member`），并按文件魔数（ELF / PE / Mach-O）拒绝所有可执行二进制文件。
4. **跨平台文件名兼容性检查**：拒绝 Windows 保留设备名（如 `con`、`nul`）或尾部带点/空格的路径段。

### 6.6.2 完整安装流水线

```
.skill ZIP 存档
  ├── 1. scan_archive_preflight_or_raise()     # 离线静态归档预检（未解压前拦截 Zip Bomb / 穿越 / 二进制）
  ├── 2. safe_extract_skill_archive()          # 安全解压至临时目录
  ├── 3. resolve_skill_dir_from_archive()      # 过滤 __MACOSX / 点文件，定位 Skill 根目录
  ├── 4. _validate_skill_frontmatter()         # 校验 SKILL.md Frontmatter 合法性
  ├── 5. _scan_skill_archive_contents_or_raise() # 两阶段扫描：enforce_static_scan + 逐文件 LLM 审查
  └── 6. 原子复制到 custom/<skill-name> 并设置沙箱可读权限（make_skill_tree_sandbox_readable）
```

## 6.7 Skill Evolution（技能演化）

DeerFlow 不仅支持静态编写与安装 Skill，还内置了完整的 **Skill Evolution** 机制，允许自定义 Skill 根据真实运行反馈持续迭代，同时保证并发安全、内容合规与可回滚性。

### 6.7.1 宿主级演化服务：`HostSkillMutationService`

`backend/packages/harness/deerflow/skills/mutations/service.py` 实现了带持久化状态机与 CAS 乐观锁的宿主能力服务 `HostSkillMutationService`，面向基于运行证据的自动化技能演化插件：

```
已封存运行证据 (CompletedRunSnapshotRow / source_ref)
        │
        ▼
  1. read_skill()   ──→ 读取目标技能当前版本与 AssetRevision
        │
        ▼
  2. stage()        ──→ 校验 Frontmatter 与配额，持久化 PENDING 提案 (SkillProposalRow)
        │               支持 idempotency_key 幂等与 24h 有效期
        ▼
  3. check()        ──→ 申请扫描预算租约，执行安全扫描并记录带 policy_version 的裁决
        │
        ▼
  4. commit()       ──→ 核对 AssetRevision (CAS) + 有效 allow 裁决 + 源运行锁
        │               写入 PREPARED 操作记录 (SkillOperationRow) → publish_prepared() 原子发布
        │               并刷新用户投影视图 (refresh_views)
        ▼
  5. revert()       ──→ 在 30 天回滚窗口内，对历史快照重新安全扫描并通过 CAS 原子回退
```

其关键工程特性包括：

- **精确证据锚定（`_sources_locked`）**：提案必须关联已封存（`evidence_seal_state == "sealed"`）的运行快照（`CompletedRunSnapshotRow`），在提交事务期间对对应 `RunRow` 加行级共享锁，确保演化依据未被删除或过期。
- **CAS 版本控制（`AssetRevision`）**：由 `(incarnation_id, mutation_seq, content_digest)` 组成；如果磁盘上的技能在 `stage` 到 `commit` 之间发生过外部修改，`commit` 会返回 `REVISION_CONFLICT`。
- **幂等性与崩溃恢复**：`stage`、`commit`、`revert` 均要求提供 `idempotency_key` 与请求指纹（`request_hash`）；进入 `PREPARED` 状态即视为不可逆准入，即使进程在发布中途崩溃，`SkillMutationRecovery` 也会在下次锁内操作时自动完成恢复。
- **强制重新扫描回滚**：即便是 `revert()` 回退到历史版本，也会先用当前最新安全策略重新扫描历史包，只有获得 `allow` 且策略版本一致时才允许发布。

### 6.7.2 对话内技能管理工具：`skill_manage_tool`

在交互式对话中，Agent 也可以通过 `backend/packages/harness/deerflow/tools/skill_manage_tool.py` 提供的工具直接创建、修改自定义 Skill 或其支持文件。该工具实现了：

- **跨事件循环的细粒度锁（`_SkillLock`）**：按 `(user_id, skill_name)` 维度加锁，兼容同步工具包装器创建的独立事件循环，避免不同用户互相阻塞。
- **两阶段写入前门禁**：每次写入 `SKILL.md` 或支持文件前都会经过静态 `enforce_static_scan` 与 LLM `scan_skill_content`（传入 `attach_tracing=False` 避免重复挂载 Langfuse 追踪 Span）。
- **历史记录与缓存联动**：写入成功后追加变更记录，刷新当前用户的系统提示词缓存（`refresh_user_skills_system_prompt_cache_async`），并发布跨进程重置标记（`publish_skills_cache_reset`）。

## 6.8 内置 Public Skills 概览

上游 `skills/public/` 目录随平台内置了覆盖研究、文档、数据与多模态生产的官方技能包（全部遵循 `SKILL.md` 规范）：

| Skill 名称 | 目录路径 | 核心能力 |
|------------|----------|----------|
| `deep-research` | `skills/public/deep-research/` | 多阶段系统化网络研究：广度探索 → 深度检索与全文精读 → 交叉验证与综合报告 |
| `github-deep-research` | `skills/public/github-deep-research/` | 面向 GitHub 仓库与开源生态的深度源码/议题调研 |
| `data-analysis` | `skills/public/data-analysis/` | 数据清洗、统计建模与洞察总结 |
| `chart-visualization` | `skills/public/chart-visualization/` | 数据图表设计与可视化输出 |
| `ppt-generation` | `skills/public/ppt-generation/` | 结合视觉风格规划、图像生成与幻灯片合成的 PPTX 制作 |
| `podcast-generation` | `skills/public/podcast-generation/` | 播客脚本撰写与音频合成工作流 |
| `image-generation` | `skills/public/image-generation/` | 提示词优化与高质量图像生成 |
| `video-generation` | `skills/public/video-generation/` | 分镜规划与短视频合成工作流 |
| `frontend-design` | `skills/public/frontend-design/` | 高质量前端界面与交互原型设计 |
| `skill-creator` | `skills/public/skill-creator/` | 辅助开发者设计、编写并校验新自定义 Skill |
| `skill-reviewer` | `skills/public/skill-reviewer/` | 依据 DeerFlow 规范审查 Skill 质量与安全性 |

所有内置技能都可在 `extensions_config.json` 的 `skills` 字段中按需启用或禁用。

## 6.9 MCP Server 扩展简介

除了内置工具与 Markdown Skill，DeerFlow 通过 **MCP（Model Context Protocol）** 原生接入外部工具与数据源。MCP Server 在 `extensions_config.json` 中以**字典键控**的 `mcp_servers` 对象声明（兼容别名 `mcpServers`）：

```json
{
  "mcp_servers": {
    "filesystem": {
      "enabled": true,
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      "env": {}
    },
    "github": {
      "enabled": true,
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "$GITHUB_TOKEN"
      }
    }
  },
  "skills": {
    "deep-research": {
      "enabled": true
    }
  }
}
```

运行时，DeerFlow 通过 `backend/packages/harness/deerflow/mcp/client.py` 中的 `build_servers_config()` 构建参数，并交由 `langchain-mcp-adapters` 的 `MultiServerMCPClient` 完成工具发现与会话管理。关于 MCP 传输模式、OAuth、`ConfigSignature` / `SharedResetMarker` 缓存协调、SQL 后台长任务及个人 MCP 权限控制，将在第十一章全面展开。

## 本章小结

本章基于上游源码系统剖析了 DeerFlow 的 Skills 与 Tools 扩展体系：

1. **概念分层**：Tool 是原子函数调用（Sandbox / Builtin / Community / MCP）；Skill 是以 `SKILL.md` 为核心的 Markdown 运行时能力包，通过 `ALLOWED_FRONTMATTER_PROPERTIES` 与 `_UniqueKeySafeLoader` 实现确定性解析。
2. **渐进加载与隔离投影**：系统提示词仅注入已启用技能摘要，支持自动按需读取与 `/skill-name` 显式激活；`skills/projection.py` 通过 `SkillProjectionPaths` 将已启用技能以深拷贝方式投影到 `/mnt/skills`，辅以符号链接边界检查与 `.projection-manifest.json` 签名校验。
3. **两阶段安全门禁**：`.skill` 安装与运行时写入均先经过确定性离线 `SkillScan`（`CRITICAL` 直接阻断），再将 `static_findings` 注入 LLM `scan_skill_content()` 进行语义审查，并默认执行 fail-closed 保护。
4. **Skill Evolution**：`HostSkillMutationService` 通过已封存运行证据、CAS 乐观锁（`AssetRevision`）、幂等键与 30 天回滚窗口保障技能安全演进；`skill_manage_tool` 支持对话内按 `(user_id, skill_name)` 加锁迭代。

> **💡 最佳实践**：始终在 `SKILL.md` 中编写清晰、具体的 `description` 与最小化的 `allowed-tools` 白名单，这既能提升渐进加载的命中准确率，也能将技能的权限边界收紧到最小必要范围。

---

**下一步**：阅读第七章，了解 Sub-Agent 的配置定义、执行流程与协作机制。
