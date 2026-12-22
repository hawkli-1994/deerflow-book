# 《DeerFlow 二次开发：理论、架构与源码剖析》

**面向硬核开发者的技术深度解析**

[![在线阅读](https://img.shields.io/badge/在线阅读-GitHub%20Pages-4f46e5?style=flat-square&logo=readthedocs&logoColor=white)](https://hawkli-1994.github.io/deerflow-book/)
[![GitHub Stars](https://img.shields.io/github/stars/hawkli-1994/deerflow-book?style=flat-square&logo=github&label=Stars)](https://github.com/hawkli-1994/deerflow-book/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/hawkli-1994/deerflow-book?style=flat-square&logo=github&label=Forks)](https://github.com/hawkli-1994/deerflow-book/network/members)
[![License](https://img.shields.io/github/license/hawkli-1994/deerflow-book?style=flat-square&label=License)](./LICENSE)

> 本书围绕 DeerFlow 2.0–2.3（`bytedance/deer-flow` `2.3.0-dev`），从理论到源码，系统讲解如何进行二次开发。
> 
> 所有代码示例均基于真实源码，确保与 DeerFlow 实现保持一致。

---

## 🚀 开始阅读

| 📖 [在线阅读（推荐）](https://hawkli-1994.github.io/deerflow-book/) | 搜索、目录导航、代码高亮、响应式布局 |
|:---|:---|
| 📄 [GitHub 阅读](./chapters/01-introduction.md) | 适合直接浏览 Markdown 源码 |

---

## 📚 书籍特色

- **源码级解析** - 每一章都深入 DeerFlow 源码，不是简单的概念介绍
- **实战导向** - 提供完整的二次开发示例，可直接用于项目
- **架构思维** - 不仅讲 "怎么用"，更讲 "为什么这样设计"
- **持续更新** - 跟随 DeerFlow 版本迭代，保持内容最新

---

## ⚡ 5 分钟快速开始

### 1. Docker 一键启动

```bash
# 克隆 DeerFlow 官方仓库
git clone https://github.com/bytedance/deer-flow.git
cd deer-flow

# 使用 Docker Compose 启动全套服务
docker-compose up -d

# 检查服务状态
docker-compose ps
```

### 2. 第一条对话测试

启动后，打开浏览器访问 `http://localhost:2026`，在对话窗口中输入：

> @web-researcher 请研究 "LangGraph 的 checkpoint 机制"，深度：技术细节级别，输出格式：Markdown 报告

DeerFlow 会自动加载 `web-researcher` Skill，执行网络搜索、信息整合，并返回结构化的研究报告。

### 3. 环境变量配置

复制配置文件模板并根据需要调整：

```bash
cp config.example.yaml config.yaml
cp extensions_config.example.json extensions_config.json
```

核心环境变量：

| 变量 | 说明 | 必填 |
|------|------|------|
| `OPENAI_API_KEY` | LLM API Key | ✅ |
| `DEERFLOW_DATABASE_URL` | PostgreSQL 连接串 | ✅ |
| `SANDBOX_MODE` | `local` / `docker` / `provisioner` | 可选，默认 `local` |
| `MCP_SERVERS_CONFIG` | MCP Server 配置文件路径 | 可选 |

详见 [附录 A · 配置参考](./chapters/appendix-a-config.md)。

---

## 📖 目录结构

### 第一部分：理论基础

| 章节 | 内容亮点 |
|------|----------|
| [第一章 · 引言](./chapters/01-introduction.md) | DeerFlow 定位、核心特性、技术栈 |
| [第二章 · 核心概念](./chapters/02-core-concepts.md) | Skill vs Tool、Sub-Agent、Sandbox、Memory、Context Engineering |
| [第三章 · 架构总览](./chapters/03-architecture.md) | 系统架构图、LangGraph Server、Gateway API、中间件链 |

### 第二部分：源码剖析 ⭐️

| 章节 | 内容亮点 | 源码文件 |
|------|----------|----------|
| [第四章 · 项目结构](./chapters/04-project-structure.md) | 目录组织、模块职责、配置体系 | - |
| [第五章 · Agent 核心](./chapters/05-agent-core.md) ✅ | **ThreadState 类型系统**、**14+ 中间件详解**、**DeerFlowClient SDK** | `agents/thread_state.py`, `agents/middlewares/` |
| [第六章 · Skills 与 Tools](./chapters/06-skills-tools.md) ✅ | **Skill 安全扫描**、**历史管理**、**安装器实现** | `skills/security_scanner.py`, `skills/manager.py`, `skills/installer.py` |
| [第七章 · Sub-Agent 体系](./chapters/07-sub-agents.md) ✅ | **SubagentExecutor**、**任务状态机**、**背景任务管理** | `subagents/executor.py`, `subagents/config.py` |
| [第八章 · Sandbox 环境](./chapters/08-sandbox.md) ✅ | **Provider 模式**、**中间件生命周期**、**安全审计** | `sandbox/sandbox_provider.py`, `sandbox/middleware.py`, `sandbox/security.py` |
| [第九章 · Memory 系统](./chapters/09-memory.md) ✅ | **JSON Profile/Facts**、**LLM 更新**、**MemoryMiddleware**、**Prompt 注入** | `agents/memory/storage.py`, `agents/memory/updater.py`, `agents/middlewares/memory_middleware.py` |
| [第十章 · Context Engineering](./chapters/10-context-engineering.md) | 上下文压缩、RAG、Token 预算分配 | - |

### 第三部分：二次开发实战 ⭐️

| 章节 | 内容亮点 | 源码文件 |
|------|----------|----------|
| [第十一章 · MCP Server 集成](./chapters/11-mcp-server.md) ✅ | **OAuth 2.0 认证**、**工具缓存**、**多传输方式** (stdio/sse/http) | `mcp/oauth.py`, `mcp/cache.py`, `mcp/client.py` |
| [第十二章 · 自定义 Skill 开发](./chapters/12-custom-skill.md) | **多模态输出 Skill**（PPT/播客/图片/视频/看板）| - |
| [第十三章 · Human-in-the-Loop](./chapters/13-human-in-the-loop.md) | 审批节点设计、审批中间件、审计日志 | - |
| [第十四章 · 企业级应用案例](./chapters/14-enterprise-cases.md) | 多租户隔离、RBAC、审计系统、**多模态内容平台**、知识库集成 | - |
| [第十五章 · 流式架构](./chapters/15-streaming-architecture.md) ✅ | **五层流式管道**、**StreamBridge**（Memory/Redis）、**SSE 协议与断线重连**、**前端 useStream Hook** | `runtime/stream_bridge/`, `gateway/routers/thread_runs.py`, `frontend/src/core/threads/hooks.ts` |

### 第四部分：平台扩展与多端生态 ⭐️

| 章节 | 内容亮点 | 源码文件 |
|------|----------|----------|
| [第十六章 · 全栈插件体系与 Capability Center](./chapters/16-plugins-capability-center.md) ✅ | **`deerflow_extension_api` 契约**、**前端资源内存快照与 CSP 沙箱**、**Capability Center 个人/平台隔离** | `packages/extension-api/`, `deerflow/capabilities/` |
| [第十七章 · IM 渠道集成与定时任务调度](./chapters/17-im-channels-scheduled-tasks.md) ✅ | **8+ 出站 IM 网关**、**`channel_connections` 绑定与多副本租约**、**公平定时调度与脱敏主动推送** | `app/channels/`, `app/scheduler/` |
| [第十八章 · Computer Use 与智能浏览器控制](./chapters/18-computer-use-browser-control.md) ✅ | **HITL 门控桌面控制（CUA）**、**Playwright `[ref]` 寻址与 DNS 固定 SSRF 防护**、**Browser Live 二进制流** | `community/cua/`, `community/browser_automation/`, `gateway/routers/browser.py` |
| [第十九章 · Terminal Workbench、Projects 与会话分享](./chapters/19-tui-projects-sharing.md) ✅ | **嵌入式 Textual TUI 与无头模式**、**Projects 指令与受追踪 Project Memory**、**`/share/<token>` 只读快照与工作区 Fork** | `deerflow/tui/`, `gateway/routers/projects.py`, `gateway/share_snapshot.py` |

### 附录

- [附录 A · 配置参考](./chapters/appendix-a-config.md) - 完整配置示例
- [附录 B · 贡献指南](./chapters/appendix-b-contributing.md) - 开发规范、PR 流程
- [附录 C · 代码示例](./chapters/appendix-c-code-samples.md) - 多模态 Skill 完整代码
- [附录 D · 术语表](./chapters/appendix-d-glossary.md) - 核心概念速查

> ✅ 标记表示本章已基于 DeerFlow 最新源码进行深度更新

---

## 🎯 阅读建议

### 不同读者的阅读路径

**🆕 Agent 开发新手**
```
第一章 → 第二章 → 第三章 → 第十二章 (快速上手 Skill 开发)
```

**🔧 二次开发工程师**
```
第四章 → 第五章 → 第六章 → 第七章 → 第十一章 (核心架构)
```

**🏢 企业级应用开发者**
```
第五章 → 第八章 → 第九章 → 第十三章 → 第十四章 → 第十五章 (生产环境与流式架构)
```

**🧩 插件与平台扩展开发者**
```
第四章 → 第六章 → 第十一章 → 第十六章 → 第十九章 (全栈插件、Capability Center 与多端工作流)
```

**🤖 平台运维与多端自动化工程师**
```
第三章 → 第八章 → 第十三章 → 第十七章 → 第十八章 (IM 渠道、定时调度、Computer Use 与浏览器控制)
```

**🔬 源码贡献者**
```
通读全书 + 附录 B + 直接阅读 DeerFlow 源码
```

---

## 📋 阅读前置要求

- **Python 3.12+** - 熟悉类型注解、异步编程
- **LangChain / LangGraph** - 了解基本概念（Graph、State、Node）
- **Agent / LLM 应用开发** - 有实际项目经验更佳
- **Docker** - 理解容器基础（用于 Sandbox 章节）

---

## 🔄 最新更新

### 2026-12-22 重大更新

全面同步上游 `bytedance/deer-flow`（`2.3.0-dev`）源码，新增第四部分（平台扩展与多端生态）及第十五章流式架构：

| 章节 | 更新内容 |
|------|----------|
| **Chapters 03–14** | 全面同步上游 `2.3.0-dev` 嵌入式运行时、中间件体系、Skills/MCP、Sandbox/Memory、Sub-Agent/Context 与 HITL/企业实践 |
| **Chapter 15** | 新增《流式架构》章节，深入剖析 Agent Worker → StreamBridge → Gateway SSE → Nginx → Frontend 五层流式事件管道 |
| **Part IV (Chapters 16–19)** | 新增《第四部分：平台扩展与多端生态》，完整覆盖 DeerFlow 2.1–2.3 八大平台子系统：全栈插件与 Capability Center、IM 渠道与定时任务、Computer Use 与智能浏览器控制、Terminal Workbench / Projects / 会话分享 |
| **Appendix A/D** | 同步更新 DeerFlow 2.3 全量配置项参考与新增核心术语 |

### 2026-06-21 重大更新

基于 DeerFlow 2.0 当前源码，对 Memory 相关内容进行了校正：

| 章节 | 更新内容 |
|------|----------|
| **Chapter 02** | 明确内置 Memory 不使用 embedding、向量数据库或相似度检索 |
| **Chapter 09** | 重写 Memory 系统章节，改为 JSON profile/facts、LLM 更新、MemoryMiddleware、prompt 注入 |
| **Chapter 10** | 将 Memory 检索示例改为 JSON facts 注入，并区分外部 RAG 扩展 |
| **Appendix A/D** | 更新 Memory 配置与术语解释 |

### 2026-05-02 重大更新

基于 DeerFlow 2.0 最新版本进展（2026 年 4 月），对以下章节进行了更新：

| 章节 | 更新内容 |
|------|----------|
| **Chapter 01** | 新增核心特性：Progressive Skill Loading、InfoQuest、多模态输出 |
| **Chapter 03** | 新增渐进式 Skill 加载在架构中的位置（3.9 节） |
| **Chapter 06** | 新增渐进式 Skill 加载机制、InfoQuest 集成 |
| **Chapter 12** | 新增多模态输出 Skill 开发（PPT/播客/图片/视频/看板） |
| **Chapter 14** | 新增企业级多模态内容生成平台（14.9 节） |

### 2026-04-09 重大更新

基于 DeerFlow 最新源码，对以下章节进行了深度更新：

| 章节 | 更新内容 |
|------|----------|
| **Chapter 05** | 新增 ThreadState 类型系统 (`NotRequired`/`Annotated`)、14+ 中间件完整列表、DeerFlowClient SDK |
| **Chapter 06** | 新增 Skill 安全扫描、历史管理、安装器实现 |
| **Chapter 07** | 新增 SubagentExecutor、任务状态机、背景任务管理 |
| **Chapter 08** | 新增 Sandbox Provider 模式、中间件生命周期、安全审计 |
| **Chapter 11** | 新增 OAuth 2.0 认证、MCP 工具缓存、多传输方式 |

---

## 🤝 参与贡献

本书是开源的，欢迎提交 PR：

1. **内容修正** - 发现与源码不符的地方
2. **章节补充** - 增加新的源码解析
3. **示例代码** - 提供更清晰的代码示例
4. **翻译** - 翻译成其他语言

详见 [附录 B · 贡献指南](./chapters/appendix-b-contributing.md)

---

## 📌 版本信息

- **DeerFlow 版本**: 2.0–2.3 (`bytedance/deer-flow` `2.3.0-dev`)
- **书籍版本**: 2026.12
- **最后更新**: 2026-12-22

---

## 📄 许可证

本书采用 [MIT 许可证](./LICENSE) 开源。

 DeerFlow 是 ByteDance 的开源项目，本书为社区贡献的二次开发指南。
