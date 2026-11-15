# 首页与会话加载性能 Implementation Plan

> **For agentic workers:** 使用 executing-plans；本轮按用户要求直接实现，不启动子 agent。提交需另获本轮指令。

**Goal:** 首页从持久索引读取少量汇总行，汇总立即返回旧快照，详情正文先于 token 显示，并显示图片数。

**Architecture:** SQLite 保存可重建的会话行与脏会话队列，后台按会话更新，B 树处理排序。保留旧接口兼容，网页使用紧凑首页接口与详情 NDJSON。汇总后台每 30 秒刷新，保留最后成功结果。

**Tech Stack:** TypeScript、Node SQLite/worker、现有网页与测试；不增加依赖。

**Spec:** 用户本轮四项要求；缓存允许短暂滞后，展示更新时间与更新状态。

## Global Constraints

- 不启动子 agent，不改 Pi 原始文件，不扫描活跃数据库的历史正文。
- 保持 schema 12 正文格式；新增派生缓存可重建，不迁移历史正文。
- 请求与 Pi 当前继续共用渲染器；未知费用、克隆历史去重与实际捕获保持原语义。
- 保留最近回退备份；先在独立工作树验证，部署只应用本轮路径。

## Review Focus

- 排序 NULL 放末尾且相同值顺序稳定，跨页不重复。
- 写入、完成、删除、隐藏、来源冲突及费用补录均能使对应会话失效。
- 持续写入时保留旧汇总；重启仍可显示；失败不把空数据当完整。
- 切换请求或离开页面取消旧任务，延迟结果不覆盖当前选择。
- 图片数只数真实内容块；JSON 文本和工具参数不能误计。

### Task 1: 持久会话排行榜

Files: `src/home-index.ts`、`src/storage.ts`、`src/async-storage.ts`、`src/storage-worker.ts`、`tests/home-index.test.ts`。

- [ ] 编写排序、脏会话增量、持久性、隐藏/冲突和排序索引查询计划测试，先验证失败。
- [ ] 实现 `homeSummaryPage` / `refreshHomeCache`；每页只返回会话摘要。后台工作让位于请求写入和用户读取。
- [ ] 验证 B 树承担排序，无全库请求聚合；记录离线样本性能。

### Task 2: 持久汇总快照

Files: 同上及 `src/server.ts`、`tests/home-performance-api.test.ts`。

- [ ] 测试旧快照在修改、计算失败和重启后仍可读取。
- [ ] 新首页快照接口立即返回已有值与时间，后台复用费用协调逻辑定期重算；不等待整库计算才响应。
- [ ] 费用/克隆既有测试继续通过。

### Task 3: 会话加载与正文优先

Files: `src/server.ts`、`src/storage.ts`、`web/app.ts`、相关 API/DOM 测试。

- [ ] 阻塞 token 任务时证明第一帧正文已到，取消和错误正确处理；旧 JSON 接口兼容。
- [ ] 会话初次只取最近 100 条摘要，完整图表数据随后后台补齐；用持久会话版本避免不变时反复传全量。
- [ ] 网页分帧接收正文和指标，后续更新保留展开状态，不让旧选择覆盖新选择。

### Task 4: 首页接入与图片数

Files: `web/app.ts`、`tests/web.test.ts`、`tests/pi-session-web.test.ts`、`docs/home-performance.md`。

- [ ] 网页使用紧凑会话行、缓存汇总与更新时间，排序期间保留旧内容。
- [ ] 共用上下文标题增加真实图片块数量；测试三种图片形状及 JSON 文本不误计。
- [ ] 全套测试、两份类型检查、构建、Biome、diff；独立直接复核后代码部署、真实 HTTP 验收。
