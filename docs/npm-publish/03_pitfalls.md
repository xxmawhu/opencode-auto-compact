# npm 发布常见坑与排查

适用版本：npm CLI 11.15.0+、Node.js 22.14.0+、GitHub Actions；口径日期 2026-12-20。

按现象查原因与处理，避免重复踩坑。

| 现象                                               | 原因                                                                                | 处理                                                                                                     |
| -------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `Unknown command: "stage"`                         | npm CLI 低于 11.15.0；Node 自带 npm 可能过旧                                        | 工作流显式 `npm install -g npm@11.15.0`，并确认 `npm --version`                                          |
| Trusted Publisher 保存成功但发布失败或 `ENEEDAUTH` | 保存时不校验字段；用户名、仓库、workflow 文件名大小写或内容不一致                   | 删除连接重建；`Workflow filename` 只填文件名并含 `.yml`/`.yaml`；确认 `id-token: write`                  |
| 首次配置后过一段时间无法发布                       | 新配置须 2 天内完成首次成功发布，否则过期                                           | 删除过期配置，新建后在 2 天内完成发布                                                                    |
| 想改现有 Trusted Publisher 的权限或环境            | 已创建连接不可编辑                                                                  | 删除旧连接后重建；或 `npm trust revoke` 后 `npm trust github`                                            |
| 发布时 OIDC 报仓库不匹配                           | `package.json` 的 `repository.url` 与 GitHub 仓库不一致                             | 修正 `repository.url` 为精确的 `owner/repo` 地址后提交                                                   |
| 复用工作流（`workflow_call`）发布失败              | 校验调用方工作流文件名，而非被调用工作流；子工作流缺 `id-token: write`              | npmjs.com 配置填调用方 workflow 文件名；父子工作流都声明 `id-token: write`                               |
| 自托管 runner 无法 OIDC 发布                       | Trusted Publishing 仅支持 GitHub-hosted runner                                      | 改用 `ubuntu-latest` 等托管 runner                                                                       |
| `npm stage approve` 打印的浏览器链接无效或回调 404 | 认证链接过期或回调失败                                                              | 到 npmjs.com **Staged Packages** 标签页用 2FA 批准/拒绝，不必重试同一链接                                |
| 暂存包想无人审批自动上线                           | 暂存发布按设计要求维护者 2FA 批准，OIDC 不能批准                                    | 改用直接发布：Trusted Publisher 勾选 `Allow npm publish`，工作流用 `npm publish`                         |
| 直接发布报版本已存在/冲突                          | 同版本仍在暂存区                                                                    | 先在 npmjs.com Staged Packages 拒绝该暂存项，再重新触发直接发布                                          |
| `npm trust list`/`list` 提示需要 OTP               | trust 与审批命令需交互式 2FA；2FA 绕过型 GAT 不支持                                 | 本人在网页完成，或用 `npm stage` 对应网页入口                                                            |
| 新包暂存后 registry 出现 `0.0.0-stage`             | 新包暂存时会创建公开占位版本                                                        | 正常现象；批准前正式版本与内容不可安装                                                                   |
| 认为 `npm whoami` 通过就有发布权限                 | `whoami` 不是 Trusted Publisher 权限检查                                            | 用实际发布验证；查看 workflow 是否 `id-token: write`                                                     |
| 期望自动产生 provenance 但没有                     | 仅 GitHub Actions/GitLab、公开仓库、公开包支持；CircleCI 与私有仓库不支持           | 核对仓库可见性与 provider；不要额外依赖 `--provenance` 手动标志                                          |
| workflow 使用 `npm stage publish` 却希望全自动     | stage 是人工审批流程                                                                | 改为 `npm publish` 并开启 `Allow npm publish`                                                            |
| 旧配置不勾选 `Allow npm publish` 直接发布失败      | 2026-09-03 后新建配置默认只允许 stage；直接发布需显式选择                           | 重建连接并勾选 `Allow npm publish`                                                                       |
| 标签推送后发布的是旧代码                           | 标签指向包含工作流修复前的提交                                                      | 将标签移动到目标提交；已推送标签用 `git push --force origin refs/tags/v<version>` 更新                   |
| CI 在干净克隆失败但本地通过                        | 依赖未入库文件（`issues/`、`audit/`、`memory/`）、依赖本地工具（如 `rg`）或本地路径 | 测试在 `tests/.tmp-*` 自建夹具；用标准工具或 workflow 显式安装；本地干净副本跑 `npm ci && npm run check` |
| release 构建使用依赖缓存导致产物不确定             | 启用了 package manager cache                                                        | `setup-node` 设 `package-manager-cache: false`                                                           |

## 快速自查

```bash
rg -n 'npm stage publish' .github/workflows/   # 全自动仓库应为空
rg -n 'NODE_AUTH_TOKEN|NPM_TOKEN' .github/workflows/   # 公共包发布应为空（私有依赖只读 token 除外）
rg -n 'node-version|npm install -g npm@' .github/workflows/
```

期望：前两条在需要全自动发布的仓库无输出；第三条显示 Node 版本与 npm CLI 版本满足适用版本要求。
