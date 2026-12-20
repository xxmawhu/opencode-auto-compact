# npm 公共包标准配置流程

适用版本：npm CLI 11.15.0+、Node.js 22.14.0+、GitHub Actions（官方文档口径 2026-12-20）。

目标：在 GitHub Actions 上用 OIDC Trusted Publishing 自动发布公共 npm 包，无需长期 token。

官方依据：

- [Trusted publishing with OIDC](https://docs.npmjs.com/trusted-publishers)
- [Staged publishing](https://docs.npmjs.com/staged-publishing)
- [npm trust](https://docs.npmjs.com/cli/v12/commands/npm-trust)

## 1. 前置条件

- npm 账号已开启 2FA。配置 Trusted Publisher 需要 2FA；批准暂存包也需要 2FA。
- 包已存在于 registry，或已完成首次发布。新建暂存发布只生成公开占位版本 `0.0.0-stage`。
- `package.json` 的 `repository.url` 与 GitHub 仓库精确一致（`owner/repo`，大小写敏感）。
- CI 使用 GitHub-hosted runner。自托管 runner 不支持 OIDC Trusted Publishing。
- 工作流固定 npm CLI 版本：直接发布要求 npm >= 11.5.1，暂存发布与 `npm trust` 要求 npm >= 11.15.0；Node.js >= 22.14.0。

## 2. 配置 npm 账号与 Trusted Publisher

1. 登录 npmjs.com，打开目标包 **Settings → Trusted publishing**。
2. 选择 **GitHub Actions**，填写：
   - **Organization or user**：GitHub 用户名或组织名。
   - **Repository**：仓库名。
   - **Workflow filename**：只填文件名并带 `.yml` 或 `.yaml`，例如 `publish.yml`。不填路径。
   - **Environment name**：可选，使用 GitHub Environment 时填写。
   - **Allowed actions**：需要全自动发布必须勾选 `Allow npm publish`；`npm stage publish` 默认始终允许。只保留 stage 时每次发布都需人工批准。
3. 保存配置。npm 保存时不校验字段正确性，错误只会在首次发布时暴露。
4. 新建配置必须在 2 天内完成首次成功发布；超时配置过期，只能删除后重建。
5. 建议在 **Settings → Publishing access** 选择 `Require two-factor authentication and disallow tokens`，停用传统 token 发布；OIDC Trusted Publishing 不受影响。

命令行管理（npm >= 11.15.0，需交互式 2FA）：

```bash
npm trust list <package>
npm trust github <package> --file publish.yml --repo <owner>/<repo> --allow-publish
npm trust revoke <package> --id <trust-id>
```

旧配置的字段不可修改；修改权限或环境需删除旧连接后新建。`npm trust` 的 2FA 绕过型 GAT 不可用。

## 3. 配置 GitHub Actions 工作流

工作流必须声明 `id-token: write`。直接发布不需要 `NODE_AUTH_TOKEN`。

```yaml
name: Publish Package

on:
  workflow_dispatch:
  push:
    tags:
      - "v*"

permissions:
  id-token: write
  contents: read

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: actions/setup-node@v6
        with:
          node-version: "24"
          registry-url: "https://registry.npmjs.org"
          package-manager-cache: false
      - name: Use npm CLI 11.15.0
        run: npm install -g npm@11.15.0
      - name: Install dependencies
        run: npm ci
      - name: Run checks
        run: npm run check
      - name: Verify tag matches package version
        if: startsWith(github.ref, 'refs/tags/')
        run: |
          VERSION="$(node -p "JSON.parse(require('fs').readFileSync('package.json', 'utf8')).version")"
          test "${GITHUB_REF_NAME}" = "v${VERSION}"
      - name: Publish package
        run: npm publish --access public
```

要点：

- 使用 `npm publish` 实现全自动发布；使用 `npm stage publish` 则进入人工审批流程，见 `02_staged_vs_direct.md`。
- release 构建不要缓存依赖，`package-manager-cache: false`。
- 工作流文件名必须与 npmjs.com 配置完全一致；`workflow_call` 复用工作流时校验的是调用方工作流文件名，父子工作流都要 `id-token: write`。
- 通过 Trusted Publishing 从公开仓库发布公开包时，npm 自动生成 provenance；无需手动加 `--provenance`，私有仓库或 CircleCI 不支持 provenance。

## 4. 发布与验证

1. 更新 `package.json` 与 `package-lock.json` 的版本号，提交到默认分支，推送。
2. 创建指向该提交的标签并推送：`git tag -a v<version> -m "<package> <version>" && git push origin refs/tags/v<version>`。标签必须指向包含工作流修复与版本号变更的提交；移动标签需 `git push --force origin refs/tags/v<version>`。
3. 在 GitHub Actions 等待 `Publish Package` 成功。失败时看 job step 状态与注解；无日志权限时本地按同样 Node/npm 版本复现。
4. 核对 registry：

```bash
npm view <package> versions --json
npm view <package> dist-tags --json
```

目标版本与 `latest` 出现即上线。`npm whoami` 不能验证 Trusted Publisher 权限；权限只能由实际发布验证。

## 5. 常见配置替代

- 需要人工审批门禁：Trusted Publisher 不勾选 `Allow npm publish`，工作流改为 `npm stage publish --access public`，维护者按 `02_staged_vs_direct.md` 审批。
- 需要管理 dist-tag：Trusted Publisher 额外开启 `Allow npm dist-tag`，npm >= 11.21.0；该权限独立于发布权限。
