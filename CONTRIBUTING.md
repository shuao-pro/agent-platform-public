# 贡献指南 / Contributing

感谢愿意一起改。这个仓库有几条硬约束，先读一眼能省掉来回：

1. **协议先于实现。** `protocol/` 里的 schema + 状态机 + 错误分类是唯一事实源。
   不要在 `nodes/` 或 `orchestrator/` 里内联复刻一份——`protocol/check-boundaries.mjs`
   会拦下来（R1–R8）。
2. **控制面不碰节点进程。** 一切经节点的 HTTP 契约，节点只被动应答。
3. **LLM 不决定结构。** 任务依赖、就绪、路由、重试都是普通代码。
4. **零运行时依赖。** `package.json` 的 `dependencies` 必须保持为空；能用
   `node:` 内置模块解决的，就不要引入第三方包。
5. **JS 与 Python 两套协议实现必须逐字节一致。** 改 `protocol/` 时两边一起改，
   否则 `protocol/test/parity.mjs` 会红。

## 开发环境

- Node.js **≥ 24**（节点侧用内置 `node:sqlite`，不需要编译原生模块）
- 可选：Python 3.11+（只用于协议 parity 与 `protocol/cli.py`）

```bash
node protocol/check-boundaries.mjs     # 分层边界
npm run test:all                       # 全量测试（不需要第二台机器）
```

`selfcheck` 与 `deploy/check.mjs` 需要真实的 Mac 节点，属于部署验收，不在 CI 里跑。

## 提交前检查清单

- [ ] `node protocol/check-boundaries.mjs` 通过
- [ ] `npm run test:all` 通过（至少跑过受影响目录的 test）
- [ ] 新增/修改的行为有对应测试；测试名写「它挡住了什么错误」，不是「它调用了什么」
- [ ] 注释只写**当前约束与为什么**，不写「以前是怎样」的来龙去脉
- [ ] 没有把凭据、内网地址、私有路径带进仓库

## 提交信息

```
<type>: <一句话说明改了什么、为什么>

<可选正文>
```

`type` 用 `feat` / `fix` / `refactor` / `docs` / `test` / `chore` / `perf` / `ci`。

## 分支与 PR

- 从 `main` 拉分支，PR 目标 `main`
- 一个 PR 只做一件事；会改协议契约的，单独开
- PR 描述里写清：改了什么、为什么、怎么验证的（命令 / 现象）

## 安全问题

**不要开公开 Issue**，走 [SECURITY.md](./SECURITY.md) 的私密通道。
