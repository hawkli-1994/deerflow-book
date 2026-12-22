# 贡献指南（Contributing Guide）

感谢你关注并愿意参与《DeerFlow 二次开发：理论、架构与源码剖析》的建设！本书是一本面向开发者的开源技术书籍，欢迎所有读者通过提交 Issue 或 Pull Request 帮助我们持续完善内容、勘误纠偏、同步上游最新源码变化。

> **区分说明**：本指南适用于**本书仓库**（`hawkli-1994/deerflow-book`）的文档与站点贡献。如果你希望为 DeerFlow 框架本身提交代码或反馈框架 Bug，请前往上游官方仓库：[bytedance/deer-flow](https://github.com/bytedance/deer-flow)（本书 [附录 B · 贡献指南](./chapters/appendix-b-contributing.md) 也整理了上游项目的开发与 PR 流程）。

---

## 行为准则

参与本仓库的所有讨论、Issue 和 Pull Request 均需遵守本项目的 [行为准则（Code of Conduct）](./CODE_OF_CONDUCT.md)。请保持友善、专业、尊重彼此的沟通氛围。

---

## 如何参与贡献

你可以通过以下方式为本书做出贡献：

1. **内容勘误与问题反馈**：发现错别字、术语不统一、代码示例与上游源码不一致、死链或网页渲染异常。
2. **新章节与内容建议**：建议新增专题章节、跟进 DeerFlow 上游新特性、补充架构图或企业级实践案例。
3. **直接提交 PR**：修复上述问题、补充代码示例、完善章节内容或改进文档站点工程配置。

---

## 提交 Issue

在提交新 Issue 前，建议先在 [Issues 列表](https://github.com/hawkli-1994/deerflow-book/issues) 中搜索是否已有类似反馈。

本仓库提供了结构化的 Issue 表单，请在 [新建 Issue](https://github.com/hawkli-1994/deerflow-book/issues/new/choose) 页面选择最合适的模板：

- **内容勘误 / 网站问题**（`bug_report.yml`）：用于报告错别字、源码分析偏差、断链、代码块渲染错乱或站点展示异常。请尽量提供涉及的章节、页面 URL 以及具体的修正建议。
- **新章节 / 内容建议**（`content_suggestion.yml`）：用于提出新增章节、上游特性跟进（如新模块或架构演进）或现有章节深化建议。如有对应的上游 PR / Issue / 源码路径，欢迎一并附上。

---

## 本地开发与预览

本书使用 [VitePress](https://vitepress.dev/) 构建静态文档站点，CI 环境使用 **Node.js 22**。

### 1. Fork 并克隆仓库

```bash
# 克隆你 Fork 后的仓库
git clone https://github.com/<your-username>/deerflow-book.git
cd deerflow-book

# 创建新的工作分支
git checkout -b docs/your-topic
```

### 2. 安装依赖与启动本地预览

```bash
# 安装依赖（与 CI 保持一致）
npm ci

# 启动 VitePress 本地开发服务器（支持热重载）
npm run docs:dev
```

启动后在浏览器打开终端提示的本地地址（通常为 `http://localhost:5173/deerflow-book/`）即可实时预览排版效果。

### 3. 提交前校验与构建

在提交 PR 之前，请务必在本地运行以下检查命令（这也是 `.github/workflows/ci.yml` 中运行的全部检查）：

```bash
# 检查所有 Markdown 文件的代码块围栏是否符合 CommonMark 规范
npm run docs:lint

# 执行完整 VitePress 生产构建
npm run docs:build
```

如需验证生产构建产物，还可以运行：

```bash
npm run docs:preview
```

---

## 章节与写作规范

### 1. 源码准确性

- 本书核心定位是**源码级解析**，所有代码示例、文件路径、类与函数签名均应以 [bytedance/deer-flow](https://github.com/bytedance/deer-flow) 真实源码为准。
- 如章节内容涉及上游新版本变更，建议在 PR 描述中注明对应的上游源码路径或提交参考。

### 2. CommonMark 代码块围栏规范（`npm run docs:lint`）

本仓库通过 `scripts/check-code-fences.mjs` 对所有 `.md` 文件执行 CommonMark §4.5 代码块围栏检查，写作时请注意：

- **必须正确闭合**：每个开启的代码块围栏（```` ``` ```` 或 `~~~`）都必须有对应的闭合围栏。
- **闭合围栏不得包含尾随文本**：闭合行只能是相同字符且长度不少于开启围栏的符号，不能在闭合围栏后附加语言标识或说明文字（例如错误的 ```` ```python ```` 闭合）。
- **嵌套代码块必须使用更长围栏或不同围栏字符**：如果在 Markdown 示例中需要展示内部代码块，外层请使用 4 个反引号（````` ```` `````）或波浪线（`~~~`），例如：

````markdown
```python
print("hello deerflow")
```
````

### 3. 导航、侧边栏与目录对齐

如果本次 PR **新增或调整了章节**，请同步检查并保持以下位置一致：

- **侧边栏配置**：在 `.vitepress/config.mjs` 的 `themeConfig.sidebar` 中注册章节，确认所属部分与标题准确。
- **README 目录表**：更新 `README.md` 中的目录结构表（必要时同步更新「最新更新」记录与 `index.md` 中的版本信息）。
- **章节页脚导航**：检查本章以及前后相邻章节底部的「下一步」或相邻章节导航链接，确保无断链或回环。

### 4. 提交 Pull Request

提交 PR 时，GitHub 会自动加载本仓库的 [Pull Request 模板](./.github/PULL_REQUEST_TEMPLATE.md)。请按模板填写：

- **变更说明（Summary）**：清晰描述本次修改的动机、范围或新增章节主题。
- **变更类型（Type of Change）**：勾选对应的变更类别。
- **章节 PR 检查清单（Chapter Checklist）**：如涉及章节新增或修改，逐项确认侧边栏、目录、页脚链接、代码块闭合及本地构建结果。

提交 PR 后，GitHub Actions 会自动触发 CI（`npm ci`、`npm run docs:lint`、`npm run docs:build`）。请确认所有 CI 检查通过。

---

## 参考链接

- 📖 在线阅读：<https://hawkli-1994.github.io/deerflow-book/>
- 💻 本书仓库：<https://github.com/hawkli-1994/deerflow-book>
- 🚀 DeerFlow 上游官方仓库：<https://github.com/bytedance/deer-flow>
