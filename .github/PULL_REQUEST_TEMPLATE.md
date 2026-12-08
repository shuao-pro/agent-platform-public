## 改了什么

<!-- 一句话说清这个 PR 做的事 -->

## 为什么

<!-- 解决什么问题；如果是 bug，写清触发条件 -->

## 怎么验证的

<!-- 贴命令与现象，不要只写「测试通过」 -->

```bash
node protocol/check-boundaries.mjs
npm run test:all
```

## 检查清单

- [ ] 没有在 `nodes/` 或 `orchestrator/` 里内联复刻协议（规则 R1–R8 通过）
- [ ] 没有新增运行时依赖（`dependencies` 仍为空）
- [ ] 改了 `protocol/` 的话，JS 与 Python 两边一起改（parity 通过）
- [ ] 新增行为有对应测试
- [ ] 没有把凭据 / 内网地址 / 私有路径带进仓库
- [ ] 安全相关改动：确认过 [SECURITY.md](../SECURITY.md) 的威胁模型
