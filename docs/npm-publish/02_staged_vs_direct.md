# 暂存发布、人工审批与全自动直发

适用版本：npm CLI 11.15.0+、Node.js 22.14.0+、GitHub Actions；口径日期 2026-12-20。

核心结论：`Staged: Maintainer approval is required` 无法通过配置或 OIDC 自动批准。暂存发布按设计要求维护者本人在 CLI 或 npmjs.com 完成 2FA 批准。要全自动发布，改用 Trusted Publisher 直接发布（`npm publish`）。

官方依据：[Staged publishing](https://docs.npmjs.com/staged-publishing)、[Trusted publishing with OIDC](https://docs.npmjs.com/trusted-publishers)、[npm stage](https://docs.npmjs.com/cli/v12/commands/npm-stage)。

## 1. 两种发布模式对比

| 项            | `npm stage publish`（暂存）                 | `npm publish`（直接）   |
| ------------- | ------------------------------------------- | ----------------------- |
| CI 认证       | OIDC Trusted Publishing                     | OIDC Trusted Publishing |
| 是否人工审批  | 必须：维护者在 CLI 或 npmjs.com 用 2FA 批准 | 不需要                  |
| 上线时点      | 批准后                                      | 工作流执行成功即上线    |
| OIDC 能否批准 | 不能；`stage approve`/`reject` 要求本人在场 | 不适用                  |
| 适用场景      | 需要人工审核门禁                            | 全自动发布              |

OIDC 仅支持 `npm publish`、`npm stage publish` 与 dist-tag 操作；`stage list`/`view`/`approve`/`reject` 不能使用 OIDC token。批准必须由维护者在 CLI 或 npmjs.com 完成 2FA。

## 2. 如何改为全自动批准

暂存包没有自动批准开关。可行路径是停止使用暂存，改为直接发布：

1. 在 npmjs.com 打开包 **Settings → Trusted publishing**。旧连接字段不可修改，删除只允许 stage 的连接，新建 GitHub Actions 连接并勾选 `Allow npm publish`。
2. 或使用命令行（需交互式 2FA）：`npm trust list <package>` 查看 ID，`npm trust revoke <package> --id <id>` 删除旧连接，再执行 `npm trust github <package> --file publish.yml --repo <owner>/<repo> --allow-publish`。
3. 工作流将 `npm stage publish --access public` 改为 `npm publish --access public`，提交并推送。
4. 若同一版本已处于暂存状态，先在 npmjs.com **Staged Packages** 标签页拒绝或批准该暂存项；否则直接发布可能因版本冲突失败。
5. 将版本标签移动到包含工作流改动的提交并推送；工作流成功后用 `npm view <package> versions --json` 核对上线。

## 3. 仍需人工审批时的操作

维护者按以下顺序处理暂存包：

1. 查看：`npm stage list [<package>]`、`npm stage view <stage-id>`、`npm stage download <stage-id>`（均不需要 2FA）。
2. 批准：`npm stage approve <stage-id>`，或在 npmjs.com **Staged Packages** 标签页点击 Approve。批准与拒绝均需 2FA。
3. CLI 浏览器认证链接可能失效或回调返回 404；此时改用 npmjs.com 网页的 Staged Packages 标签页批准，无需重复生成链接。
4. 网页可批量批准多个版本：一次最多 100 个版本，同一包每次只能选一个版本，共享一次 2FA；批量操作按账号逐步开放。
5. 新包首次暂存会公开占位版本 `0.0.0-stage`；批准前正式版本与内容不可安装。

## 4. 相关限制

- 传统 2FA 绕过 token 的直接发布正在被限制，2027-02-28 起停用。CI 直接发布应迁移到 OIDC Trusted Publishing，不用长期 token。
- 迁移顺序：先验证 OIDC 发布成功，再在 Publishing access 选择禁用 token，最后吊销不再使用的 automation token。
