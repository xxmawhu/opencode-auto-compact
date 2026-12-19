# opencode-auto-compact

给 OpenCode 增加固定阈值的自动上下文压缩：会话空闲且上下文超过 40000 token 时，自动压缩该会话的上下文。

同时支持 OpenCode v1 与 v2。

读者：安装并使用插件的 OpenCode 用户。

## 功能

插件只在同时满足两个条件时触发压缩：

1. 会话进入空闲状态（当前回合已结束，没有进行中的任务）。
2. 该会话的上下文长度超过 40000 token。

两个条件缺一不可。会话忙碌时不会触发；上下文不超过阈值时不会触发。

阈值 40000 token（40K）是固定值。插件不提供选项、环境变量或配置文件来修改它。

阈值必须低于宿主自身的上下文压缩触发点。opencode 2.6.0 实测约在 165k–172k 提示 token 处自行压缩，且与模型标称窗口无关：本机 134 个会话库中 93 次宿主自动压缩，82 次落在 160k–170k，同期模型标称窗口为 1M。40K 远低于该触发点，在 opencode 2.6.0 上插件先于宿主压缩，触发时点由插件决定。

触发后由 OpenCode 压缩该会话的上下文，只保留摘要继续后续工作。压缩失败时插件不中断会话，限制重试频率后在下一次空闲时再试。

其余时间插件不介入会话内容，不注入提示，不修改配置，不产生额外网络请求。

## 阈值为什么是 40K

40K 是编译期常量（`40_000` token），不读选项、环境变量或配置文件。定量依据：

- 成本最低：1.0M 上下文的单任务，40K 压缩到 20K 为 $0.3654；60K 为 $0.4864，150K 为 $1.0148，不压缩为 $6.2559。重放本机 119 个真实任务，40K 总成本 $4.60，150K 为 $13.12（低 65%），不压缩为 $85.64（低 94.6%）。
- 窗口可用：40K 是实测首请求中位上下文 26,876 token 的 1.49 倍，也是压缩目标 20K 的 2 倍。首回合不会被立即压缩；每次压缩后仍有 20K 余量，按中位每请求增长 992 token 约可再走 20 次请求。
- 时点确定：宿主原生压缩点约 169K，40K 留出 129K 余量，宿主自身压缩不会先于插件发生。

代价是压缩频率：119 个真实任务在 40K 下全部至少压缩一次（中位 5 次、最多 152 次），150K 下中位 0 次、仅 48.7% 的任务压缩。每次压缩用摘要替代原始细节，高频压缩会增加信息损失；40K 是已测阈值网格的最低点，继续下移会进一步抬高频率。

## 成本分析

阈值决定长任务的 API 成本。基于真实使用记录（135 个会话库、119 个任务、12,349 对相邻请求增量，另有 184 个 ai 用户项目的运行日志）与 DeepSeek Flash 官方定价的测算见 [成本分析](docs/cost-analysis.md)：

![任务成本 vs 压缩阈值](docs/cost-analysis/cost-vs-threshold.png)

要点：达到 1.0M 上下文的长任务（981 次请求）不压缩约 $6.26，阈值 40K 压缩到 20K 约 $0.36，节省 94.2%；119 个真实任务在 40K 下中位压缩 5 次、单任务成本中位 $0.019（不压缩 $0.071）。统计只读 token 计数与时间戳，不含会话内容。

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

4. 让任一长会话的上下文超过 40000 token，结束当前回合。多轮读不同内容才能累积上下文；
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
