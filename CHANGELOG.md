# 变更记录 / Changelog

本文件按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 组织，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 性能

- 控制台前端按区块做「输入签名」脏检查，SSE 事件引发的重绘只更新变化的区块；
  DAG 布局按「任务 id + 依赖」缓存，运行中刷新不再每帧重算 rank 与坐标。
- 控制台切换计划时丢弃迟到的旧详情/日志响应，避免上一个计划的表格画进当前计划。
- 计划索引从 O(n²) 降到 O(n)：上一轮条目先按文件建索引，循环内不再扫全表。
- 台账读取按 `mtime + size` 缓存解析结果；静态文件按 `mtime + size` 缓存服务端字节，
  静态资源不再每次刷新同步重读。

### 安全

- token 比较改为恒定时间（`core/secure-compare.mjs`），控制台与节点执行口同时生效。
- 所有响应默认带 `X-Content-Type-Options: nosniff` 与 `Referrer-Policy: no-referrer`；
  控制台 HTML 增加 CSP 与 `X-Frame-Options: DENY`。
- 节点放行非回环地址但未设置 token 时，启动阶段打印明确警告。

### 工程化

- 新增 `.editorconfig`、`SECURITY.md`、`CONTRIBUTING.md`、`CHANGELOG.md`、
  Dependabot 配置、Issue / PR 模板。

### 修复

- 控制台计划副标题在非 Windows 平台上无法剥掉 `plans` 目录前缀的问题。
- 控制台预览产物时未检查 HTTP 状态，错误响应会被当成文件内容显示。

## [2.0.0]

首个公开版本：Windows 控制面 + Mac 执行节点，DAG 调度、验收态、事件流、
租约、worktree 隔离与热切换，双语文档。
