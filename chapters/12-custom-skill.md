# 第十二章 · 自定义 Skill 开发

> **本章目标**：
> 1. 掌握上游 Markdown `SKILL.md` 技能包的目录布局与 `ALLOWED_FRONTMATTER_PROPERTIES` 规范
> 2. 理解安装时 Frontmatter 校验、两阶段安全扫描（`SkillScan` + LLM 审查）与 `/mnt/skills` 投影规则
> 3. 掌握自定义 Skill 的运行时演化工作流（`skill_manage_tool` 与 `HostSkillMutationService`）及企业级、多模态实战模式

## 12.1 自定义 Skill 开发流程

在 DeerFlow 中，自定义 Skill 是以 `SKILL.md` 为核心的**声明式 Markdown 运行时技能包**，而非独立的 Python 执行器插件。其完整开发与生命周期流程如下：

```
┌─────────────────────────────────────────────────────────────────────────┐
│                    DeerFlow Custom Skill 生命周期                        │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                         │
│  1. 编写 SKILL.md ──→ 2. 补充支持文件 ──→ 3. 校验与扫描 ──→ 4. 安装部署  │
│      (Frontmatter        (references/        (validation.py    (.skill   │
│       + 工作流指令)       templates/          + SkillScan       ZIP 包或 │
│                           scripts/            + LLM 审查)       custom/) │
│                           assets/)                                      │
│                                                                 │       │
│                                                                 ▼       │
│                                                          5. 触发与演化   │
│                                                            (自动渐进加载 │
│                                                             /skill-name │
│                                                             + Evolution)│
└─────────────────────────────────────────────────────────────────────────┘
```

## 12.2 Skill 目录布局与 `SKILL.md` 规范

### 12.2.1 真实目录结构

所有自定义 Skill 存放在用户隔离的 `custom/` 目录下（运行时由 `backend/packages/harness/deerflow/skills/projection.py` 仅复制已启用的技能包投影到沙箱的 `/mnt/skills/custom/<skill-name>/`）：

```
skills/custom/enterprise-finance-analyst/
├── SKILL.md                  # 必需：YAML Frontmatter + Markdown 工作流指令
├── references/               # 可选：财务指标口径、审计规范参考文档
│   └── kpi-definitions.md
├── templates/                # 可选：报告 Markdown / HTML 模板
│   └── quarterly-report.md
├── scripts/                  # 可选：Agent 通过 bash 工具在沙箱中执行的脚本
│   └── calc_metrics.py
└── assets/                   # 可选：品牌 Logo、图表配色配置等静态资源
    └── palette.json
```

> **⚠️ 注意**：一个技能包内只能在根目录放置唯一的 `SKILL.md`。安装器和静态扫描器（`package-nested-skill-md` 规则）会直接拒绝包含嵌套 `SKILL.md` 的技能包。

### 12.2.2 `ALLOWED_FRONTMATTER_PROPERTIES` 完整字段规范

`backend/packages/harness/deerflow/skills/frontmatter.py` 定义了严格的前置元数据白名单 `ALLOWED_FRONTMATTER_PROPERTIES`。**任何未列入该集合的顶层键都会在安装校验阶段被直接拒绝**：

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

**关键字段编写要点：**

1. **`name`（必填）**：必须为 hyphen-case（仅包含小写字母 `a-z`、数字 `0-9` 和单个连字符 `-`，不能以 `-` 开头或结尾，不能包含 `--` 或 `/`，长度 ≤ 64）。同时需避开 Windows 保留设备名（如 `con`、`nul`）。
2. **`description`（必填）**：非空字符串，长度 ≤ 1024，**禁止包含尖括号 `<` 或 `>`**。它会被直接注入系统提示词的技能目录，是 Agent 决定是否渐进加载本技能的核心依据。
3. **`allowed-tools`（可选）**：DeerFlow 采用**白名单**机制控制技能可用工具。支持 YAML 字符串列表，也支持 Agent Skills 标准的空格分隔字符串；使用空格分隔字符串时，`parser.py` 会将便携别名自动标准化（例如 `Bash` → `bash`、`Read` → `read_file`、`Write` → `write_file`、`Edit` → `str_replace`、`WebSearch` → `web_search`、`WebFetch` → `web_fetch`）。
4. **`required-secrets` 与 `secrets-autonomous`（可选）**：声明技能脚本运行所需的环境变量密钥列表（每项可为环境变量名字符串或 `{name: "API_KEY", optional: true}` 对象）。若希望防止模型在自主加载技能时自动绑定敏感密钥，请将 `secrets-autonomous` 设为 `false`，仅在用户显式 `/skill-name` 激活时注入。
5. **`metadata`（可选）**：所有自定义标签（如 `tags`）、分类或内部编号都应放在 `metadata` 字典下，而不要直接写成顶层键。

### 12.2.3 完整的有效 `SKILL.md` 示例

````markdown
---
name: web-researcher
description: 面向多源网络调研、一手资料抓取与带引用结构化研究报告生成的自定义技能。
version: 1.0.0
author: DeerFlow Community
license: MIT
compatibility: ">=2.0.0"
argument-hint: "<研究主题与深度要求>"
allowed-tools:
  - web_search
  - web_fetch
  - read_file
  - write_file
  - present_files
metadata:
  tags:
    - research
    - web
    - analysis
---

# Web Researcher Skill

## 适用场景

当用户需要围绕特定技术、行业或竞品开展多轮检索、全文精读并输出带来源引用的 Markdown 研究报告时使用本技能。

## 执行步骤

1. **界定范围**：拆分核心子问题与需要验证的关键事实。
2. **广度检索**：调用 `web_search` 收集权威官方文档、论文与技术博客。
3. **深度精读**：对高价值链接调用 `web_fetch` 获取全文，避免仅依赖搜索摘要。
4. **交叉验证**：对比不同来源的数据口径，标注发布时间与潜在分歧。
5. **生成交付物**：将结构化报告写入 `/mnt/user-data/outputs/research-report.md`，附上完整参考链接列表，并调用 `present_files` 展示给用户。

## 调用方式示例

在对话中直接描述研究需求由 Agent 自动加载，或使用显式 Slash 命令激活：

```text
/web-researcher 请调研 LangGraph 的持久化 Checkpoint 架构并输出对比报告
```
````

### 12.2.4 触发方式：自动渐进加载与 `/skill-name` 显式调用

在 DeerFlow 中，自定义 Skill 有两种标准触发方式：

1. **自动渐进加载**：启用后的 Skill 会将其 `name`、`description` 和容器路径 `/mnt/skills/custom/<name>/SKILL.md` 注入系统提示词摘要。当用户提问与 `description` 匹配时，Agent 主动调用 `read_file` 读取完整 `SKILL.md` 并按指引工作。
2. **显式 Slash 命令激活**：由 `backend/packages/harness/deerflow/skills/slash.py` 解析严格语法 `/skill-name <任务描述>`（匹配正则 `^/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+|$)`）。注意不要将自定义 Skill 命名为 `RESERVED_SLASH_SKILL_NAMES` 中的控制保留字（`agent`、`bootstrap`、`context`、`goal`、`help`、`memory`、`model`、`models`、`new`、`status`），否则消息会被对话控制层截获。

## 12.3 安装时校验与两阶段安全扫描

### 12.3.1 Frontmatter 安装期校验（`skills/validation.py`）

无论是通过 `.skill` 压缩包安装还是通过 Skill Evolution 提交变更，DeerFlow 都会调用 `backend/packages/harness/deerflow/skills/validation.py` 中的 `validate_skill_frontmatter_text()` 执行纯逻辑校验：

- **重复键拒绝**：底层调用 `frontmatter.py` 的 `_UniqueKeySafeLoader`，任何重复的 YAML 键（含 merge key 冲突）直接报错。
- **白名单键检查**：`set(frontmatter.keys()) - ALLOWED_FRONTMATTER_PROPERTIES` 非空即拒绝。
- **名称与描述规则**：严格校验 hyphen-case 命名、`name` ≤ 64 字符、`description` 非空且不含 `<`/`>` 且 ≤ 1024 字符。
- **字段类型检查**：校验 `allowed-tools` 为合法字符串或字符串列表、`required-secrets` 为列表且 `optional` 为布尔值、`secrets-autonomous` 为布尔值。

### 12.3.2 `.skill` 打包与两阶段安全扫描清单

将自定义 Skill 打包为 `.skill`（ZIP 文件）时，只需压缩技能目录本身：

```bash
cd skills/custom
zip -r web-researcher.skill web-researcher \
  -x "*.pyc" -x "*/__pycache__/*" -x "*/.DS_Store" -x "*/.git/*"
```

安装器（`backend/packages/harness/deerflow/skills/installer.py`）在落地文件前会依次执行：

1. **归档预检与安全解压**：拒绝超过 4096 个成员或总解压体积超过 512 MB 的归档；拦截路径穿越（`..`）、绝对路径、Windows ADS 冒号路径、符号链接以及 ELF/PE/Mach-O 可执行二进制文件。
2. **阶段一离线 `SkillScan`（`skills/skillscan/orchestrator.py`）**：对 `SKILL.md` 及 `scripts/` 中代码做 AST/正则确定性检测。编写自定义脚本时务必避免触发以下 `CRITICAL` 阻断规则：
   - 禁止在 Python 脚本中使用 `eval()`、`exec()`、`compile()`（`python-dynamic-exec`）。
   - 禁止 `subprocess` 开启 `shell=True`（`python-shell-exec`），应使用固定参数列表且 `shell=False`。
   - 禁止在技能包内硬编码私钥或云/API Token（`secret-private-key`、`secret-cloud-token`），应通过 `required-secrets` 声明。
   - 禁止访问云元数据地址 `169.254.169.254`（`network-cloud-metadata`）或读取敏感宿主机路径后发起外网请求（`python-sensitive-exfil`）。
3. **阶段二 LLM 语义审查（`skills/security_scanner.py`）**：将阶段一的非阻断 `static_findings` 注入审核 Prompt，由 `scan_skill_content()` 逐文件判定 `allow` / `warn` / `block`。**注意：对于 `scripts/` 等可执行文件，必须拿到 `allow` 才放行，`warn` 也会阻止安装。**

## 12.4 自定义 Skill 的运行时管理与演化工作流

### 12.4.1 对话内创建与迭代（`skill_manage_tool`）

借助 `backend/packages/harness/deerflow/tools/skill_manage_tool.py`，Agent 可以在对话中直接协助用户创建或迭代自定义 Skill，并维护 `references/`、`templates/`、`scripts/`、`assets/` 下的支持文件：

- **并发隔离**：通过按 `(user_id, skill_name)` 分片的 `_SkillLock` 串行化同一技能的并发修改，并兼容同步工具包装器创建的独立事件循环。
- **安全门禁与投影同步**：写入前强制经过 `enforce_static_scan` + `scan_skill_content`，落盘后刷新用户系统提示词缓存并发布共享缓存重置标记，下次获取沙箱时 `/mnt/skills/custom/` 投影会自动重建生效。

### 12.4.2 宿主级 Skill Evolution 事务流（`HostSkillMutationService`）

对于自动化评测与持续演化流水线，`backend/packages/harness/deerflow/skills/mutations/service.py` 提供了强一致的 `HostSkillMutationService`：

| 阶段 | 方法 | 核心保障 |
|------|------|----------|
| 1. 读取基线 | `read_skill(source_ref, name)` | 校验已封存运行证据（`CompletedRunSnapshotRow`），返回当前 `SkillRevisionView` 与 `AssetRevision` |
| 2. 暂存提案 | `stage(source_refs, target_ref, expected_revision, content, idempotency_key)` | 校验候选 `SKILL.md` Frontmatter 与包体大小配额，持久化 `PENDING` 提案（默认 24 小时有效，单用户最多 20 条） |
| 3. 安全检查 | `check(proposal_id)` | 申请扫描预算租约并执行两阶段扫描，将带 `policy_version` 与 15 分钟有效期的裁决写回提案 |
| 4. 原子提交 | `commit(proposal_id, idempotency_key, assessment_ref)` | 校验 CAS 版本号（防并发覆盖）、`decision == "allow"` 与最新策略版本，进入 `PREPARED` 不可逆准入后通过 `publish_prepared()` 原子发布并刷新投影视图 |
| 5. 安全回滚 | `revert(operation_id, expected_current_revision, idempotency_key)` | 在 30 天回滚窗口内，对历史快照用当前策略重新扫描通过后执行 CAS 原子回退 |

## 12.5 企业级与多模态 Skill 实战模式

在 DeerFlow 中，企业级能力与多模态产物（PPT、播客、图片、视频、数据看板）均采用 **「`SKILL.md` 工作流声明 + `scripts/` 沙箱辅助脚本 + `/mnt/user-data/outputs/` 产物交付」** 的统一模式，无需编写任何框架级 Python 插件基类。

### 12.5.1 企业合规与代码审查 Skill 示例

下面是一个符合 `ALLOWED_FRONTMATTER_PROPERTIES` 的企业合规审查 `SKILL.md`：

````markdown
---
name: enterprise-compliance-review
description: 对企业业务文档与制度草案执行隐私、安全与合规清单核查，并输出带整改建议的审查报告。
version: 1.0.0
author: Enterprise Compliance Team
license: Proprietary
allowed-tools:
  - read_file
  - write_file
  - bash
  - present_files
metadata:
  department: legal-and-security
  tags:
    - enterprise
    - compliance
    - audit
---

# Enterprise Compliance Review Skill

## 审查标准

请先使用 `read_file` 读取 `/mnt/skills/custom/enterprise-compliance-review/references/policy-checklist.md` 获取最新公司合规红线。

## 工作流

1. 读取待审查文档全文（位于 `/mnt/user-data/uploads/` 或用户指定路径）。
2. 如需批量脱敏或模式匹配，调用 `bash` 运行：
   ```bash
   python /mnt/skills/custom/enterprise-compliance-review/scripts/check_pii.py /mnt/user-data/uploads/target.md
   ```
3. 对照合规清单逐项核查隐私数据（PII）、机密级别标注与审批要件。
4. 按 `templates/review-report.md` 模板生成结构化报告至 `/mnt/user-data/outputs/compliance-report.md`，并调用 `present_files` 交付。
````

### 12.5.2 多模态输出 Skill 通用架构

参考上游 `skills/public/ppt-generation/SKILL.md`、`podcast-generation/SKILL.md`、`video-generation/SKILL.md` 等官方实现，自定义多模态 Skill 的标准做法如下：

```
skills/custom/custom-ppt-builder/
├── SKILL.md                   # 定义风格规范、分镜/大纲 JSON 结构与生成步骤
├── templates/
│   └── deck-plan-schema.json  # 幻灯片规划 JSON Schema
├── scripts/
│   └── build_pptx.py          # 使用 python-pptx 将素材组装为 .pptx（固定参数，无 shell=True）
└── assets/
    └── corporate-theme.json   # 企业配色与字体规范
```

**`SKILL.md` 片段示例：**

````markdown
---
name: custom-ppt-builder
description: 按企业视觉规范规划大纲并将图文素材合成可下载的 PPTX 演示文稿。
version: 1.0.0
author: Brand Design Team
allowed-tools:
  - read_file
  - write_file
  - bash
  - present_files
required-secrets:
  - name: IMAGE_GEN_API_KEY
    optional: true
secrets-autonomous: false
metadata:
  output_format: pptx
---

# Custom PPT Builder

## 生成流程

1. 根据用户主题规划 5–15 页演示文稿大纲，并写入 `/mnt/user-data/workspace/deck-plan.json`。
2. 调用沙箱脚本合成演示文稿：
   ```bash
   python /mnt/skills/custom/custom-ppt-builder/scripts/build_pptx.py \
     --plan /mnt/user-data/workspace/deck-plan.json \
     --output /mnt/user-data/outputs/presentation.pptx
   ```
3. 校验输出文件非空后，调用 `present_files` 将 `/mnt/user-data/outputs/presentation.pptx` 呈现给用户。
````

**配套沙箱脚本（`scripts/build_pptx.py` 精简示例）：**

```python
import argparse
import json
from pathlib import Path
from pptx import Presentation


def build_deck(plan_path: Path, output_path: Path) -> None:
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    prs = Presentation()

    title_slide = prs.slides.add_slide(prs.slide_layouts[0])
    title_slide.shapes.title.text = plan["title"]

    for slide_spec in plan.get("slides", []):
        slide = prs.slides.add_slide(prs.slide_layouts[1])
        slide.shapes.title.text = slide_spec["title"]
        body = slide.placeholders[1].text_frame
        for idx, point in enumerate(slide_spec.get("key_points", [])):
            p = body.paragraphs[0] if idx == 0 else body.add_paragraph()
            p.text = point

    output_path.parent.mkdir(parents=True, exist_ok=True)
    prs.save(str(output_path))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    build_deck(args.plan, args.output)
```

> **🏢 企业级建议**：多模态脚本应采用显式命令行参数（`argparse`）读写 `/mnt/user-data/workspace/` 与 `/mnt/user-data/outputs/`，不要硬编码绝对宿主机路径，也不要在脚本中使用动态代码执行或拼接 Shell 命令，以确保顺利通过两阶段安全扫描。

## 12.6 本地验证、安装与调试

在打包发布之前，可以直接调用上游 Harness 提供的校验器与静态扫描器在本地完成预检：

```python
from pathlib import Path
from deerflow.skills.validation import validate_skill_frontmatter_text
from deerflow.skills.security_static_scanner import enforce_static_scan

skill_dir = Path("skills/custom/web-researcher")
content = (skill_dir / "SKILL.md").read_text(encoding="utf-8")

# 1. 校验 Frontmatter 白名单、命名与字段类型
is_valid, message, skill_name = validate_skill_frontmatter_text(content)
assert is_valid, f"Frontmatter invalid: {message}"

# 2. 运行确定性离线 SkillScan（发现 CRITICAL 将抛出 StaticScanBlockedError）
findings = enforce_static_scan(skill_dir, skill_name=skill_name)
print(f"Skill '{skill_name}' passed validation with {len(findings)} non-blocking finding(s).")
```

验证通过后，即可打包为 `.skill` 归档并通过 Gateway API 安装或直接拷贝至自定义技能目录进行端到端测试：

```bash
# 1. 打包 .skill 归档
cd skills/custom && zip -r /tmp/web-researcher.skill web-researcher

# 2. 在对话中使用显式 Slash 命令验证触发与投影路径
# 输入：/web-researcher 请调研 DeerFlow 的 Skill 投影机制
```

## 本章小结

本章系统讲解了上游 DeerFlow 自定义 Skill 的开发、校验与演化全流程：

1. **Markdown 技能包结构**：以 `SKILL.md` 为核心，辅以 `references/`、`templates/`、`scripts/`、`assets/` 受控子目录，运行时通过 `skills/projection.py` 仅投影已启用的技能至 `/mnt/skills`。
2. **严格 Frontmatter 规范**：仅允许使用 `ALLOWED_FRONTMATTER_PROPERTIES` 中的 11 个顶层字段，采用 `allowed-tools` 白名单、`required-secrets` 密钥声明与 `secrets-autonomous` 自主绑定开关。
3. **两阶段安全门禁**：安装与演化写入均先经确定性离线 `SkillScan` 检测，再由 LLM `scan_skill_content()` 结合 `static_findings` 审查，可执行脚本必须显式获得 `allow`。
4. **触发与持续演化**：支持自动渐进加载与 `/skill-name` 显式激活，并可通过 `skill_manage_tool` 或宿主级 `HostSkillMutationService`（`stage` → `check` → `commit` → `revert`）实现带 CAS 保护的持续演化。

> **🏢 企业级建议**：将 `validate_skill_frontmatter_text()` 与 `enforce_static_scan()` 纳入企业内部 Skill 仓库的 CI 流水线，在合并 PR 前即自动拦截不合规的 Frontmatter 字段、硬编码密钥与危险脚本模式。

---

**下一步**：阅读第十三章，掌握 Human-in-the-Loop 的设计模式与审批机制。
