# 安全策略 / Security Policy

## 支持的版本 / Supported versions

项目以 `main` 分支为唯一维护线。修复只落在最新版本上。

| 版本 | 支持 |
| ---- | ---- |
| 2.x  | ✅   |
| < 2  | ❌   |

## 报告漏洞 / Reporting a vulnerability

**请不要公开开 Issue。** 用 GitHub 的私密通道：

1. 打开仓库 → **Security** → **Report a vulnerability**（GitHub Private Vulnerability Reporting）
2. 或直接联系维护者（见仓库主页 / `package.json` 的 author 字段）

请尽量附上：

- 受影响的版本 / commit
- 复现步骤或最小 PoC
- 影响面（仅本机？能否跨网段触达？是否需要在允许名单内？）
- 你希望的披露时间

我们会先在私密通道里确认与修复，再和你商定公开披露的时间。

## 威胁模型 / Threat model（这个项目默认假设什么）

理解下面几条，能快速判断一个「安全问题」是否真的成立：

- **执行口本身就是任意代码执行。** `nodes/mac/agent.mjs` 的 `/exec` 与
  `runtime-shell` 会跑 shell。它的安全边界是 **IP 允许名单 + Bearer token**
  （`DSH_GATEWAY_ALLOW` / `DSH_GATEWAY_TOKEN`），不是沙箱。把允许名单开到
  非回环地址却没设 token，等于把 shell 交给同网段任何人——启动时会打警告。
- **控制台默认只监听 `127.0.0.1`。** 监听其他地址时自动关闭「运行 / 停止」
  这类有副作用的 POST。`CONSOLE_TOKEN` 可选；一旦设置，`/api/*`（含 SSE）
  都需要 `?token=` 或 `X-Console-Token`。Token 出现在 URL 里，因此响应带
  `Referrer-Policy: no-referrer`，避免顺 Referer 外泄。
- **路径一律当外部输入。** 节点给的产物路径过 `resolveInside`（拒绝 `..`
  与符号链接式逃逸），上传落盘过 `uploadAllowed`（按目录 `resolve` 后比较，
  不是字符串前缀）。
- **TLS 钉指纹。** 对外链路可开 HTTPS 并按证书指纹固定；钉的是连接上的叶子
  证书指纹，不只看链是否由同一 CA 签发。

## 已经在做的基线

- 响应默认带 `X-Content-Type-Options: nosniff` 与 `Referrer-Policy: no-referrer`；
  控制台 HTML 额外带 CSP（`script-src 'self'`）与 `X-Frame-Options: DENY`。
- token 比较走恒定时间（`core/secure-compare.mjs`），不靠响应耗时泄露前缀。
- 上传先写 `.part` 再原子改名，超限中途删除，不留半截文件。
- 凭据不得进入协议层：`protocol/check-boundaries.mjs` 的 R6 规则会拒绝
  schema / 语义文件里出现 token、Bearer 或硬编码密钥。
