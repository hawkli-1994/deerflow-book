# 更新日志（Changelog）

本项目的所有重要变更都将记录在此文件中。

本更新日志遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，并按书籍版本里程碑（`YYYY.MM`）组织记录。

## [Unreleased]

### 新增

- 新增开源社区健康文件：`CONTRIBUTING.md`（中文贡献指南）、`CODE_OF_CONDUCT.md`（Contributor Covenant v2.1）与 `CHANGELOG.md`。
- 新增结构化 GitHub Issue 表单模板：`.github/ISSUE_TEMPLATE/bug_report.yml`（内容勘误 / 网站问题）、`.github/ISSUE_TEMPLATE/content_suggestion.yml`（新章节 / 内容建议）及 `.github/ISSUE_TEMPLATE/config.yml`。

## [2026.12] - 2026-12-22

### 新增

- 新增**第四部分：平台扩展与多端生态**（第十六至十九章），完整覆盖 DeerFlow 2.1–2.3 八大平台子系统：
  - **第十六章 · 全栈插件体系与 Capability Center**（`chapters/16-plugins-capability-center.md`）：解析 `deerflow_extension_api` 契约、前端资源快照与 CSP 沙箱、Capability Center 个人与平台能力隔离（#27）。
  - **第十七章 · IM 渠道集成与定时任务调度**（`chapters/17-im-channels-scheduled-tasks.md`）：解析全出站多端 IM 网关、`channel_connections` 绑定、多副本租约、公平定时调度与脱敏主动推送（#27）。
  - **第十八章 · Computer Use 与智能浏览器控制**（`chapters/18-computer-use-browser-control.md`）：解析 HITL 门控桌面控制（CUA）、Playwright `[ref]` 寻址、DNS 固定 SSRF 防护与 Browser Live 二进制流（#28）。
  - **第十九章 · Terminal Workbench、Projects 与会话分享**（`chapters/19-tui-projects-sharing.md`）：解析嵌入式 Textual TUI 与无头模式、Projects 指令与受追踪 Project Memory、`/share/<token>` 只读快照与工作区 Fork（#28）。
- 新增**第十五章 · 流式架构**（`chapters/15-streaming-architecture.md`），深入剖析 Agent Worker → StreamBridge（Memory/Redis）→ Gateway SSE → Nginx → Frontend `useStream` 五层流式事件管道与断线重连机制（#8）。
- 新增 Pull Request VitePress 构建校验 CI 工作流（`.github/workflows/ci.yml`）（#15）。
- 新增 Pull Request 模板（`.github/PULL_REQUEST_TEMPLATE.md`），规范章节变更检查清单（#17）。
- 新增零依赖 CommonMark §4.5 代码块围栏检查脚本（`scripts/check-code-fences.mjs`）及 `npm run docs:lint` 命令，并集成至 CI 与部署工作流（#18）。
- 新增受信任 PR 安全自动合并工作流（`.github/workflows/auto-merge.yml`），在 CI 通过且满足安全校验后自动合并并触发部署（#19）。

### 变更

- 全面同步上游 `bytedance/deer-flow`（`2.3.0-dev`）源码至**第三章至第十四章**，涵盖嵌入式运行时、中间件链、Skills/MCP、Sandbox/Memory、Sub-Agent/Context 与 HITL/企业实践（#22、#23、#24、#25、#26）。
- 同步更新**附录 A（配置参考）**与**附录 D（术语表）**，补充 DeerFlow 2.3 新增配置项与核心术语（#24、#28）。
- 在 `.vitepress/config.mjs` 侧边栏、`README.md` 目录与阅读路径、`index.md` 首页与版本信息及第十七章 ↔ 第十八章页脚中接入第四部分完整导航。
- 对齐第十五章在 `.vitepress/config.mjs` 侧边栏、`README.md` 目录表与章节页脚中的导航链接（#17）。
- 升级依赖版本：`nanoid`（3.3.11 → 3.3.18，#12）、`source-map-js`（1.2.1 → 1.2.2，#14）、`vue` 与 `@vue/server-renderer`（#16）。

### 修复

- 修复多处 Markdown 代码块错误闭合导致的页面渲染混乱问题（#11、#18）。

## [2026.06] - 2026-06-21

### 变更

- 基于 DeerFlow 2.0 源码全面校正 Memory 系统文档：
  - **第二章**：明确内置 Memory 不使用 embedding、向量数据库或相似度检索。
  - **第九章**：重写 Memory 系统剖析，围绕 JSON Profile/Facts 存储、LLM 更新、MemoryMiddleware 与 Prompt 注入展开。
  - **第十章**：将 Memory 检索示例更新为 JSON Facts 注入，并区分外部 RAG 扩展。
  - **附录 A / 附录 D**：同步更新 Memory 配置参考与术语解释。
- 更新书籍版本元信息（`README.md`、`index.md`）。

## [2026.05] - 2026-05-02

### 新增

- 新增**附录 C · 代码示例**（`chapters/appendix-c-code-samples.md`），提供多模态 Skill 完整实现代码。
- 新增**附录 D · 术语表**（`chapters/appendix-d-glossary.md`），提供核心概念速查。
- 同步 DeerFlow 2.0 新特性解析：
  - **第一章 / 第三章 / 第六章**：新增渐进式 Skill 加载（Progressive Skill Loading）与 InfoQuest 集成剖析。
  - **第十二章 / 第十四章**：新增多模态输出 Skill 开发（PPT / 播客 / 图片 / 视频 / 看板）及企业级多模态内容生成平台案例。
- 为各章补充学习目标、章节总结与提示框，并在 `README.md` 中新增 5 分钟快速开始指南。
- 新增 `renovate.json` 自动化依赖更新配置。

### 变更

- 更新**第四章 · 项目结构**（2026-04-28），同步最新目录组织与模块职责。
- 补充**第三章**前端架构小节，优化**第十二章** `SKILL.md` 与多模态代码示例。
- 统一**第七章**中的 Sub-Agent 术语规范，并对齐全书中间件列表与代码块语言标识。

### 修复

- 修复**第十四章**章节编号错误及全书多处语法与排版问题。

## [2026.04] - 2026-04-09

### 新增

- 新增 VitePress 文档站点（`.vitepress/config.mjs`、`index.md`、`package.json`）与 GitHub Actions 自动部署至 GitHub Pages 工作流（`.github/workflows/deploy.yml`）。
- 新增 `LICENSE`（MIT 许可证）。
- 基于 DeerFlow 真实源码深度增强核心章节：
  - **第五章**：新增 `ThreadState` 类型系统、14+ 中间件完整剖析与 `DeerFlowClient` SDK。
  - **第六章**：新增 Skill 安全扫描、历史管理与安装器实现。
  - **第七章**：新增 `SubagentExecutor`、任务状态机与背景任务管理。
  - **第八章**：新增 Sandbox Provider 模式、中间件生命周期与安全审计。
  - **第十一章**：新增 MCP OAuth 2.0 认证、工具缓存与多传输方式（stdio/sse/http）。
- 更新 `README.md`，补充在线阅读入口、书籍特色与各章源码高亮说明。

### 变更

- 将部署工作流的 Node.js 升级至 22，并升级 GitHub Actions 至 v4/v5 消除废弃警告。
- 将 `package-lock.json` 切换为官方 npm 镜像源。

### 修复

- 升级 `vite` 至 `^6.2.6` 修复上游安全漏洞。
- 清理全书残留的历史 SwarmMind 引用，统一为 DeerFlow。
- 修复第一章拼写错误（`Creaetion` → `Creation`）与 `.gitignore` 规则。

## [2026.03] - 2026-03-31

### 新增

- 仓库初始化，完成全书初版内容：
  - **第一部分（理论基础）**：第一章（引言）、第二章（核心概念）、第三章（架构总览）。
  - **第二部分（源码剖析）**：第四章（项目结构）至第十章（Context Engineering）。
  - **第三部分（二次开发实战）**：第十一章（MCP Server 集成）至第十四章（企业级应用案例）。
  - **附录**：附录 A（配置参考）、附录 B（贡献指南）。
