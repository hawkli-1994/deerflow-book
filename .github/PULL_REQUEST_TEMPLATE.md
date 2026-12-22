## 变更说明 / Summary

<!-- 请简要描述本次 PR 的修改内容或新增章节主题 -->

## 变更类型 / Type of Change

- [ ] 新增章节 / New chapter
- [ ] 内容修正或源码同步 / Content fix or source sync
- [ ] 示例代码补充 / Code sample update
- [ ] 导航、配置或工程改进 / Navigation, config, or tooling

## 章节 PR 检查清单 / Chapter Checklist

<!-- 如本次 PR 新增或调整了章节，请逐项确认以下内容 -->

- [ ] 已在 `.vitepress/config.mjs` 的 `sidebar` 中注册章节，且所属部分与标题准确 / Registered in `.vitepress/config.mjs` sidebar with matching part and title
- [ ] 已更新 `README.md` 目录表（以及必要的更新日志与 `index.md` 版本信息） / Updated `README.md` table of contents (and changelog / `index.md` version metadata if applicable)
- [ ] 已检查本章及相邻章节底部的「下一步」页脚导航链接，无回环或断链 / Verified prev/next chapter footer links (no loops or broken links)
- [ ] 已检查 Markdown 代码块闭合正确、渲染无错乱 / Verified all Markdown code fences are properly closed
- [ ] 已在本地运行 `npm run docs:build` 并确认 VitePress 构建通过 / Verified `npm run docs:build` passes locally
