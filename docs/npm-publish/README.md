# npm 公共包发布规范

适用版本：npm CLI 11.15.0+、Node.js 22.14.0+、GitHub Actions；口径日期 2026-12-20。

面向需要从 CI 发布公共 npm 包的项目维护者。文档说明 Trusted Publisher 标准配置、全自动直发步骤、暂存发布的人工审批边界与常见坑。

- 维护者：`opencode-auto-compact` 项目（ai 用户 `ai_33u3a7sdqpye`）
- 更新日期：2026-12-20
- 代码开发路径：`/mnt/beegfs_data/usr/maxx/dev/agents-tools/plugin/opencode-auto-compact`
- 文档维护路径：项目 `docs/npm-publish/`，rsync 同步到本目录
- 功能范围：npm 公共包发布配置、Trusted Publisher、staged publishing、常见故障与自查

## 文档列表

| 序号 | 文件                     | 用途                                                                                 |
| ---- | ------------------------ | ------------------------------------------------------------------------------------ |
| 01   | `01_standard_setup.md`   | 标准配置流程：账号 2FA、Trusted Publisher、GitHub Actions 工作流、标签发布与上线验证 |
| 02   | `02_staged_vs_direct.md` | 暂存发布与直接发布对比；如何关闭人工审核、改为全自动批准                             |
| 03   | `03_pitfalls.md`         | 常见坑与排查：版本、字段校验、认证链接失效、reusable workflow、provenance 等         |

## 结论摘要

- CI 全自动发布公共包：使用 OIDC Trusted Publishing 直接执行 `npm publish`。Trusted Publisher 配置勾选 `Allow npm publish`。
- `npm stage publish` 不是全自动发布。暂存包必须由维护者在 CLI 或 npmjs.com 通过 2FA 批准，OIDC 不能批准。
- 新建 Trusted Publisher 后必须 2 天内完成首次成功发布，否则配置过期失效。
- 不要依赖本地工具与运行时目录。CI 在干净克隆上执行 `npm ci` 与完整检查。

## 使用准则

- 先按 `01_standard_setup.md` 配置 Trusted Publisher，再推送版本标签。
- 需要人工审批门禁时按 `02_staged_vs_direct.md` 使用 `npm stage publish`；需要全自动发布时改用直接发布。
- 发布前核对 `package.json` 的 `name`、`version`、`repository.url` 与标签 `v<version>` 一致。
- 引用本文档的版本要求时同时引用适用版本行；npm 行为随 CLI 版本变化。

## 禁止行为

- 不要在需要全自动发布的 workflow 中使用 `npm stage publish` → 改为 `npm publish` 并在 Trusted Publisher 勾选 `Allow npm publish`。自查：`rg -n 'npm stage publish' .github/workflows/`，期望无输出（明确保留人工审批的仓库除外）。
- 不要在公共包发布 workflow 中配置长期 `NODE_AUTH_TOKEN` / `NPM_TOKEN` → 改为 `permissions: id-token: write` 的 OIDC 发布。自查：`rg -n 'NODE_AUTH_TOKEN|NPM_TOKEN' .github/workflows/`，期望无输出（安装私有依赖的只读 token 除外）。
- 不要把审批链接失效当作已发布 → 在 `npm stage list` 与 `npm view <pkg> versions` 核对状态。自查：`npm view <pkg> versions --json`，期望目标版本已出现。
- 不要在 CI 中依赖本地才有的命令行工具或未入库目录 → 使用标准工具或在 workflow 显式安装，测试自建夹具。自查：干净克隆执行 `npm ci && npm run check`，期望退出码 0。
