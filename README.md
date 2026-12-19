# opencode-auto-compact

给 OpenCode 增加固定阈值的自动上下文压缩：会话空闲且上下文超过 200000 token 时，自动压缩该会话的上下文。

同时支持 OpenCode v1 与 v2。

读者：安装并使用插件的 OpenCode 用户。

## 功能

插件只在同时满足两个条件时触发压缩：

1. 会话进入空闲状态（当前回合已结束，没有进行中的任务）。
2. 该会话的上下文长度超过 200000 token。

两个条件缺一不可。会话忙碌时不会触发；上下文不超过阈值时不会触发。

阈值 200000 token（200K）是固定值。插件不提供选项、环境变量或配置文件来修改它。

宿主自身也会压缩上下文。opencode 2.6.0 实测在约 169k 提示 token 处自行压缩，与模型标称窗口无关：本机 135 个会话库有 105 次宿主自动压缩，压缩前中位 169,407，同期模型标称窗口为 1M。200K 高于该点，宿主通常先压缩；插件只压缩已超过 200K 的空闲会话。

触发后由 OpenCode 压缩该会话的上下文，只保留摘要继续后续工作。压缩失败时插件不中断会话，限制重试频率后在下一次空闲时再试。

其余时间插件不介入会话内容，不注入提示，不修改配置，不产生额外网络请求。

## 阈值为什么是 200K

200K 是编译期常量（`200_000` token），不读选项、环境变量或配置文件。定量依据：

- 成本：1.0M 上下文的单任务（981 次请求）每请求平均成本 200K 为 $0.001432，100K 为 $0.001191，900K 为 $0.006242，不压缩为 $0.007536。200K 比不压缩低 81.0%，比 100K 高 20.2%。
- 窗口：200K 是实测首请求中位上下文 26,876 token 的 7.4 倍，是压缩后中位上下文 56,910 token 的 3.5 倍。按中位每请求增长 992 token，约 175 次请求后才达到阈值。
- 时点：宿主原生压缩中位 169,407 token，200K 高于该点，宿主在 opencode 2.6.0 上通常先压缩。

代价是长上下文：阈值越高，每次正常请求携带的上下文越长，每请求成本随之上升。981 次请求的长任务在 200K 下压缩 6 次；中位 59 次请求、p90 171 次请求的任务不触发插件压缩。

## 成本分析

阈值决定长任务的 API 成本。基于真实使用记录（135 个会话库、119 个任务、13,055 次请求、12,820 对相邻请求增量，另有 184 个 ai 用户项目的运行日志）与 DeepSeek Flash 官方定价的测算见 [成本分析](docs/cost-analysis.md)：

![每请求平均成本 vs 压缩阈值](docs/cost-analysis/cost-per-request-vs-threshold.png)

要点：达到 1.0M 上下文的长任务（981 次请求）不压缩约 $7.39，阈值 200K 压缩到 57K 约 $1.40，节省 81.0%。100K 更便宜，但压缩次数升到 21 次，且优势依赖压缩输入命中缓存。统计只读 token 计数与时间戳，不含会话内容。

## 安装

安装方式是把插件文件复制到 OpenCode 配置目录。

```sh
git clone https://github.com/xxmawhu/opencode-auto-compact.git
cd opencode-auto-compact
bash install.sh
```

克隆使用 HTTPS，匿名只读，不需要 GitHub 账号、SSH 密钥或仓库访问权限。

默认目标目录是 `${XDG_CONFIG_HOME:-$HOME/.config}/opencode`。需要换目录时设置 `OPENCODE_CONFIG_DIR`：

```sh
OPENCODE_CONFIG_DIR=/path/to/opencode bash install.sh
```

安装脚本只复制文件，不构建、不联网、不改 `opencode.json`。重复执行会覆盖旧副本。

安装后重启 OpenCode，插件在启动时加载。

安装布局固定：扫描目录里只有一个入口 `plugin/opencode-auto-compact-<build-id>.ts`，共享实现位于 OpenCode 扫描目录之外的 `opencode-auto-compact-lib/`。入口文件名与实现目录都按构建内容寻址：每次安装把实现写入 `opencode-auto-compact-lib/lib-<build-id>/`，在 `opencode-auto-compact-lib/build-id` 记录当前版本，并把入口写成带同一 build-id 的新文件名，旧的入口与实现目录随之删除。宿主按解析后的 URL 缓存 ES 模块，入口与实现换名后重载才真正执行新代码；生效阈值见启动日志 `thresholdTokens`。启动日志不会出现 `failed to load plugin` 告警；插件在同一进程只生效一次，不会重复触发压缩。安装脚本会清理旧版本遗留的 `plugins/opencode-auto-compact.ts` 与旧入口名，避免宿主重复加载。

## 更新与卸载

```sh
git pull
bash install.sh
```

```sh
bash install.sh --uninstall
```

更新和卸载后都需要重启 OpenCode；未重启时宿主热重载若重新扫描 `plugin/`，也会按新入口文件名加载新构建。

## 验证

1. 重启 OpenCode。
2. 确认扫描目录只有一个入口文件（文件名带 build id）：

   ```sh
   ls "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugin/opencode-auto-compact"-*.ts
   ls "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugin" | grep -c '^opencode-auto-compact'
   ```

   第一条列出唯一入口，第二条计数应为 1。

   v1 还可在 `opencode debug info` 的 `plugins:` 列表中核对。v2 已移除 `debug info` 子命令，
   改按第 3 步的运行记录核对；`opencode plugin list` 依赖后台服务，不作为判据。

3. 查看运行记录，每次启动新增一行 `auto-compact runtime activated`，`entry` 标注本次宿主代次：

   ```sh
   grep -c '"message":"auto-compact runtime activated"' \
     "${XDG_STATE_HOME:-$HOME/.local/state}/opencode-auto-compact/auto-compact.log"
   ```

   重启前后计数相差 1 表示入口只加载一次；同一次启动出现两行表示入口被重复加载。
   同一行 `thresholdTokens` 为本次生效阈值，安装新副本后该值应随之变化。
   v1 启动日志中的 `failed to load plugin` 应为 0。

4. 让任一长会话的上下文超过 200000 token，结束当前回合。多轮读不同内容才能累积上下文；
   反复读同一文件会被宿主去重，每轮增量只有数百 token。
5. 会话空闲后自动压缩，无需手动操作。
6. 复核结果看日志的分类计数与 `effectiveTokens` 数值（本次评估计入的有效提示 token 数）。
   日志行数每启动一个宿主就增加，不作判据。

## 运行记录

插件把每次空闲评估与压缩结果写到自己的日志文件：

```text
${XDG_STATE_HOME:-~/.local/state}/opencode-auto-compact/auto-compact.log
```

每次评估一行，压缩成功一行，记录会话 ID、当时的 token 数与阈值。文件超过 2 MiB 时轮转为 `auto-compact.log.1`。

日志里出现 `idle session evaluated against the fixed threshold` 表示插件已生效但上下文未达阈值；出现 `compacted an idle session over the fixed threshold` 表示已自动压缩。

同一个日志文件由该用户的多个 OpenCode 进程共同追加：每次启动各写一行启动记录与一行订阅记录。判断是否生效按各条消息的条数与 `effectiveTokens` 数值，不要按日志行数。

## 兼容性

- OpenCode v1 与 v2 均可使用。
- 运行时只依赖 OpenCode 自身接口，没有第三方运行时依赖。
- 单个入口同时服务 v1 与 v2，插件每进程只生效一次，不会重复触发压缩。
