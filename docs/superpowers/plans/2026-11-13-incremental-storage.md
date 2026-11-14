# 增量上下文存储 Implementation Plan

> **执行方式：** 用户要求直接实现，使用 executing-plans；不使用子 agent。已确认方案，无需重新选择执行方式。

**状态：** 实现、自查和验收已完成。609 项完整测试、两套类型检查、构建、Biome 与 diff 检查通过；当前 schema 11 一致副本全量迁移核验通过，数据库减少 35.7%。用户确认停服窗口后，已从当时最新主库完成 schema 11→12 切换，约 9 分 22 秒；首页和原始／转发请求对比接口检查通过。主工作目录及隔离工作树均保留实现，未提交、未推送，未删除现网备份。已清理自有验收副本约 7.62 GB。实际结果见[上线验收](../../benchmarks/storage-incremental-live-2026-11-13.md)。

**Goal:** 请求只存变化，正文块复用，同时可无损还原和快速比较。
**Architecture:** 有限深度快照补丁＋独立内容块，SQLite 外键管理生命周期，复用既有 worker 和离线发布协议。
**Tech Stack:** TypeScript / Node >=24 / node:sqlite / node:zlib。
**Spec:** docs/superpowers/specs/2026-11-13-incremental-storage-design.md

## Global Constraints

- WAL＋FULL、单写 worker、30 秒写入截止时间与流式转发保持。
- 原始/转发请求、任意 JSON、字段顺序、Unicode/NUL、图片、分支、费用不丢失。
- 不使用子 agent，不改动正在运行的根目录产品代码，不删除既有备份。
- 提交按功能，取得本轮提交指令才提交；不推送。

## Review Focus

- UTF-8 分块边界、NUL、空文本和重复块：逐字还原并验证哈希。
- 删除基础请求、同父多分支与清理：保留仍被后代使用的对象。
- 事务失败后 ID 重用：缓存不能返回回滚前的对象。
- 原始/转发请求不同、字段重排、上下文截断：两个版本都准确恢复。
- schema 11 历史与旧缓存：迁移验证全量内容，缓存兼容并保持全局保留量。

## Task 1: 内容对象与增量快照

Files: src/storage-content.ts, src/storage-snapshots.ts, src/storage-schema.ts；tests/storage-content.test.ts, tests/storage-snapshots.test.ts。

- [x] 用真实内存 SQLite 写上述边界测试并观察失败。
- [x] ContentStore.put(text:string):number / read(id:number):string / collect():void；块边界 2/8/32 KiB，小对象 8 KiB，读取校验长度/hash。
- [x] SnapshotStore.save(scope:string,text:string):number / read(id:number):string / collect():number[]；补丁最大深度 16，refs 持有新增单位，回收返回受影响单位。
- [x] 通过聚焦测试及类型检查。

## Task 2: 接入运行时、缓存与差异

Files: src/storage.ts, src/async-storage.ts, src/storage-worker.ts, src/pi-payload.ts, src/server.ts；相应 tests。

- [x] 先写长会话、删除基础请求、回滚、Pi 多代、响应和原始请求缓存的集成测试。
- [x] units/Pi/response 引用内容对象，records 引用快照，删除沿引用关系收集。
- [x] 新 Pi 请求缓存走 worker 复用内容对象，兼容旧文件并合并保留规则；后台清理按捕获版本删除，保留等待期间重新捕获的请求。
- [x] 提供同会话轻量请求差异 API，测试不读取正文及原始/转发版本。
- [x] 聚焦回归通过。

## Task 3: 离线迁移

Files: src/storage-migration-copy.ts, src/storage-migration.ts, tests/legacy-schema.ts, tests/storage-migration*.test.ts。

- [x] 先测试 schema 11、0–10 到 12 的原文、快照及引用等价；篡改新正文/引用必须拒绝。
- [x] 重用现有批次上限与安全发布流程，逐条验证还原内容，报告逻辑引用和实际节省。
- [x] 原有崩溃/恢复、WAL、空间、目录锁测试全部通过。

## Task 4: 基准与交付

Files: scripts/storage-incremental-benchmark.ts, docs/storage-migration.md, docs/benchmarks/*, README.md。

- [x] 对追加、长正文小改动、重复图片运行相同输入旧/新基准。
- [x] 全套 node --test tests/*.test.ts（609 项全部通过，64.69 秒）、两套 typecheck、Biome、build、git diff --check。
- [x] 自查 diff、更新设计/计划/运行说明，准备可审核的部署结果；现网迁移保持原库与备份。

验收及代价见[基准和真实副本报告](../../benchmarks/storage-incremental-2026-11-13.md)：真实副本保留 16,468 条请求、281,888 条 Pi 历史，复制和独立全量核验共约 8 分钟。千次请求基准的数据库加缓存减少 89.8%；原始缓存写入 p95 和峰值 RSS 增加，报告中保留实测结果。验收副本不得用于覆盖继续写入的主库。
