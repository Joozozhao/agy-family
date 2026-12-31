# agy-family

**专为 Google One AI Pro / Ultra（Antigravity）家庭组拼车打造的透明用量看板。**

<p>
  <a href="https://www.npmjs.com/package/agy-family"><img alt="npm version" src="https://flat.badgen.net/npm/v/agy-family?color=E85D04"></a>
  <img alt="Node 22.13+" src="https://img.shields.io/badge/node-%E2%89%A522.13-0EA5E9?style=flat-square">
  <img alt="Zero dependencies" src="https://img.shields.io/badge/dependencies-0-10B981?style=flat-square">
  <a href="./LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-6366F1?style=flat-square"></a>
  <a href="./CONTRIBUTING.md"><img alt="PRs Welcome" src="https://img.shields.io/badge/PRs-welcome-10B981?style=flat-square"></a>
  <a href="https://linux.do/"><img alt="LINUX DO" src="https://img.shields.io/badge/LINUX_DO-Community-1677FF?style=flat-square"></a>
</p>

**简体中文** · [English](./README.en.md)

> **解决什么痛点？**
> Google 家庭组（最多 6 人）共享同一个 Antigravity 额度池，但官方**只显示总剩余，不展示每个成员各用了多少**——额度提前见底时根本说不清是谁用超了。
>
> **它起什么作用？**
> 每位成员在本机装一个零依赖客户端，在本地提取**用量统计**（时间、模型、Token、参考金额）汇总到你们私有的看板里，把**每人用了多少、占共享池几成、有没有超过约定份额**算得明明白白；还可在后台开启**超额自动中断**，成员用超后在发往模型前直接拦截请求并给出剩余恢复时间；**绝不上传任何聊天内容、代码或账号密码**。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xy-tuoren/agy-family)

![Antigravity 家庭组透明看板预览](https://raw.githubusercontent.com/xy-tuoren/agy-family/main/assets/dashboard-preview.png)

<details>
<summary><strong>查看更多界面截图（成员详情 · 暗色模式 · 防篡改审计 · 规则与版本门禁）</strong></summary>

| 成员详情抽屉（本轮限额 · 7 天走势） | 暗色模式 &amp; 24 小时用量节律 |
| :---: | :---: |
| ![成员详情](https://raw.githubusercontent.com/xy-tuoren/agy-family/main/assets/member-detail.png) | ![暗色模式](https://raw.githubusercontent.com/xy-tuoren/agy-family/main/assets/dashboard-dark.png) |

| 防篡改审计与跨时段异常排查 | 配额规则 · 三级定价 · 最低版本门禁 |
| :---: | :---: |
| ![防篡改审计](https://raw.githubusercontent.com/xy-tuoren/agy-family/main/assets/admin-audit.png) | ![配额与规则](https://raw.githubusercontent.com/xy-tuoren/agy-family/main/assets/admin-rules.png) |

</details>

---

## 针对哪些痛点？怎么解决？

- **额度用爆说不清是谁超额 → Gemini / Claude 双池透明核算**：同时统计 **Antigravity 2.0 桌面端、IDE、`agy` CLI** 以及 **Orca / T3 Code / 独立 ACP**，对照共享 5h / 周池拆出 Gemini 与 Claude 两条独立进度条（区分「已满额」与「超额」），支持把仅用网页端的家人设为 **`0%` 不占份额**，并可配置超额群提醒（飞书 / 钉钉 / 企微 / Telegram / Discord）。
- **只提醒拦不住继续超用 → 超额自动中断请求与按池放行**：后台「配额与规则」支持三档策略（默认仅提醒 / 手动锁定 / **`auto-lock` 超额自动拦截**）。开启后，超额成员在发送消息前会由本地 Hook 直接中断请求并弹出明确提示（不消耗额度）；双池模式下若仅单池超额，只暂停超额池并提示切回仍有额度的另一模型池；切回个人非家庭组号自动放行。
- **隐私与自查**　用量同步包含小时统计、设备标识、版本、账号校验状态和可用额度。提示词、回复、代码、文件路径和 Google 凭据不会发给看板。可用 `agy-family sync --dry-run` 预览，或用 `agy-family audit` 查看本机最近保存的成员上报内容。
- **切号混算 / 删记录少报 / 绕过拦截 → 自动免计 + 防篡改对账**：切到非家庭组 Gmail 自动暂停上报避免误算；服务端按已上报的最高累计值对账，内置删记录检测、跨时段异常掉额归因、锁定期间上报提醒（`lock.bypassed`）与逐设备版本门禁（`426` 恢复指引）。
- **不想专门花钱买服务器 → 零成本私有部署**：零依赖单包，可直接跑在 **Cloudflare Workers + D1 永久免费层**，也支持 **Docker / Node.js SQLite** 自托管。

---

## 超额自动中断（客户端请求拦截）

除用量统计与群提醒外，`agy-family` 还支持在成员用超约定份额时**直接中断后续模型请求**，防止单人把整周共享额度耗光。

- **开启方式**：打开看板右上角 **「家庭组管理」→「配额与规则」→「超额处置策略」**，按需选择：
  1. **仅提醒（默认）**：看板标红并推送 Webhook 提醒，不阻断对话。
  2. **手动锁定**　管理员在「家庭成员」中点击「锁定」，选择全部模型池、仅 Gemini 或仅 Claude，填入可选原因后保存。单池可选手动解除或在该池本周重置时解除。
  3. **超额自动锁定（`auto-lock`）**：成员超出个人配额后，客户端在发出模型请求前自动中断，不消耗额外额度。
- **被中断时的客户端提示示例**：
  > 🔒 agy-family 已拦截本次请求：本轮家庭组 Gemini 共享额度已超出约定上限（已用个人限额 172.5%，占共享池 34.5% / 分配份额 20%），已按管理员策略自动暂停 Gemini 模型。预计 6d3h 后自动恢复。当前 Claude 池仍有可用额度，请显式切换为 Claude 模型即可继续使用（或切换到非家庭组 Google 账号，输入 `/family` 查看详情）。
- **核心机制**：
  - **按模型池独立中断**：双池模式下，仅 Gemini 超额只拦 Gemini，切换到仍有额度的 Claude 池可正常继续（反之亦然）。
  - **重复拦截提示**　桌面端和 IDE 在同一会话内重复投递相同消息时，同一模型池和锁定策略在 60 秒内只提示一次，每次重试仍会检查并执行拦截。新消息、其他会话或锁定范围变化会重新提示。CLI 重试保留简短错误，方便脚本识别失败。可输入 `/family` 查看当前状态。
  - **手动暂停的期限**　定时暂停按保存时确认的该池重置时间解除。时间未知或已变化时，请先刷新并确认。手动解除或到期后恢复原自动策略，其他超额限制仍然有效。调高份额不会解除手动暂停。各设备收到策略后生效，自动选模可能命中受限池，请明确选择可用模型。
  - **新一周的待核对用量**：还有设备未同步时，Gemini 和 Claude 周池分别估算。若本周全员核实的消耗不足 5 个百分点，服务端可参考同一家庭、同一套餐、同一池上一周期的可信费率。无法解释的掉额暂不摊给成员，补传后重新计算。若本周还没有全员核实的读数，也没有可信的历史费率，通常仍按已上报用量分摊。周中重置后，如果看板已标记重置时间、其他成员还没同步且用量有参考价格，看板会按套餐和模型池估算已上报用量能解释的消耗，其余部分留待核对。手填余额不触发这项估算。每池只保留一份内部样本，包含重置时间、套餐、活跃成员 ID 和每个百分点的参考费用。升级时不从旧数据补建样本。服务端按池核对观测时间，迟到或同一时刻重放的套餐变化和余额回升不会清除较新的样本。
  - **设备未同步时的自动锁定**：默认情况下，若暂估超额且已上报用量较大，系统会先锁定，其他成员补传后若不再超额则自动解除。更担心误锁？在「配额与规则 → 超额自动锁」开启「用量同步核实后再自动锁定」（`autoLockRequireFullSync`，默认关闭）。订阅模式下，暂估超额只提醒并显示待同步成员，Gemini 和 Claude 分别核实。设备长期离线可能推迟该池的锁定；手动锁和独立费用上限不受影响。
  - **豁免与锁定期间上报**　管理员默认豁免，切到个人号时自动放行，`/family` 始终可用。只锁 Claude 时，`lock.bypassed` 提醒仅统计 Claude 增量。小时汇总无法确认请求开始时间，提醒可能包含锁前补报或在途任务。

---

## 快速上手（需 Node.js ≥ 22.13）

**升级到 v0.7.33**　成员在需要更新的设备上运行 `agy-family update` 和 `agy-family sync --no-probe`，无需重新加入或部署看板。启动器切换本地代理端口后，下一次 Stop 会接管待传任务。`agy-family doctor --offline` 可查看最近的网络错误码，如 `ECONNREFUSED`。

管理员需备份并更新原看板一次。Node.js 和 Docker 启动时自动升级 SQLite。手动部署 Worker 时，先对原 D1 应用 [0028](./packages/worker/migrations/0028_weekly_snapshot_segments.sql) 和 [0029](./packages/worker/migrations/0029_billing_statements.sql)，再部署新版。月费结算默认关闭。

**升级到 v0.7.32**　在受影响的设备上运行 `agy-family update`，再运行 `agy-family sync --no-probe`。待传任务会由新版接管。如果用 v0.7.31 或更早的版本启动了 `agy-family sync --watch`，请用原参数重启一次。成员无需重新加入。管理员更新原看板后即可启用版本记录和告警修复，相对 v0.7.31 无新增数据库迁移。

**升级到 v0.7.31**　旧版 Antigravity IDE 停传或 macOS 上 Homebrew 更新 Node 后 Hook 失效时，在该设备运行 `agy-family update`，再运行 `agy-family sync`。已启用的 Hook 会跟随更新。用 npm 手动安装的用户可运行 `agy-family hook on` 刷新命令。只要稳定路径指向当前 Node，就会优先使用该路径。

成员无需重新加入或部署。使用 Cloudflare Workers 的管理员如需修复 Webhook 投递，请更新原 Worker。相对 v0.7.30 无新增数据库迁移。

**从 v0.7.29 升级**　在出现重复拦截提示的设备上运行 `agy-family update` 即可。此次修复作用于客户端，无需重新加入家庭组、重新部署看板或迁移数据库。

**从 v0.7.28 升级**　每个看板由管理员更新一次。先备份数据库，Docker / Node.js 沿用原数据卷或 SQLite 文件，启动后自动迁移。Cloudflare 用新版 `agy-family deploy` 更新原项目，或在发布 Worker 前将原 D1 的迁移依次应用到 [0026](./packages/worker/migrations/0026_device_activity.sql) 和 [0027](./packages/worker/migrations/0027_member_lock_pool.sql)。既有手动锁仍覆盖全部模型池。

普通成员无需部署看板或重新加入。v0.7.28 客户端已能识别单池限制。要看到新增的触发方式、Hook 检查与策略接收时间，或在离线时分别判断同时生效的手动和自动限制，请在运行客户端的设备上执行 `agy-family update`，再执行 `agy-family sync`。

### 1. 管理员：部署看板（二选一）

#### 方式一：Cloudflare 免费部署（推荐 · 免服务器）

```sh
npm i -g agy-family
agy-family deploy
```

按终端向导选择本机家庭组主号，即可自动完成 **创建 D1 与 Worker 部署 → 绑定共享额度 → 免密打开看板**。

#### 方式二：Docker / VPS 自托管（内置 SQLite）

- **一行脚本部署**（自动生成管理员密钥，默认仅监听 `127.0.0.1:8787`）：
  ```sh
  curl -fsSL https://raw.githubusercontent.com/xy-tuoren/agy-family/main/scripts/docker-deploy.sh | bash
  ```
- **Docker Compose 部署**（适合配域名与反代）：
  ```sh
  git clone https://github.com/xy-tuoren/agy-family.git && cd agy-family
  cp .env.example .env
  # 在 .env 填写随机 AGY_FAMILY_ADMIN_KEY（可用 openssl rand -hex 32 生成）
  # 前置 Caddy / Nginx / Cloudflare Tunnel 反代时，建议设置 PUBLIC_BASE_URL 与 TRUST_PROXY=1
  docker compose up -d
  ```
- **关联本地 CLI**（用于发邀请和免密打开看板；升级只需 `docker compose pull && docker compose up -d`）：
  ```sh
  agy-family host link --url https://family.example.com --admin-key <AGY_FAMILY_ADMIN_KEY>
  ```

### 2. 管理员：邀请成员

```sh
agy-family invite "Alice" --email "alice@gmail.com" --quota 20
```

会同时生成**发给成员直接粘进 AI 聊天框的话术**，以及终端一行加入命令（对仅使用 Gemini 网页端、不分配 Antigravity 额度的家庭成员可传 `--quota 0`）。

订阅模式下 Gemini 周池和 Claude（第三方）周池分开核算，可以用 `--quota-gemini <pct>` / `--quota-claude <pct>` 给单个池单独设份额（不传则沿用 `--quota`，`0` 表示不分配该池；每个池各自合计不超过 100%），也可以之后在管理面板的成员编辑里调整。

已有成员要加一台电脑，可在后台点「新增设备码」，或运行 `agy-family invite "Alice" --add-device --label "工作电脑"`。附加码是持续有效的成员凭据，请私下交付。每名成员最多保留 16 个附加码，满额时拒绝新建并保留原码。设备名额另算，最多 8 台。只有确定要让所有旧设备重新加入时才用「重置码」。

成员起计按整小时保留用量。以 UTC+8 看板为例，设置 23:46 起计时，23:45 和 23:47 的两次请求都会计入。后台会显示实际起点 23:00，勾选清理历史记录也只会删除 23:00 之前的小时桶。

### 3. 成员：一行加入（之后自动同步）

```sh
npm i -g agy-family
agy-family join "agyfam://join?d=..."
```

加入后每轮对话自动同步，并可在 **Antigravity 2.0 桌面端 / IDE / `agy` CLI** 中 **0 Token** 使用 `/family` 指令：

- `/family`（支持 `7d` / `cycle` / `30d`）— 查看排行与个人额度进度
- `/family open` — 免密打开网页看板
- `/family audit` — 预览最近保存的成员上报数据（验证无隐私）
- `/family sync` · `agy-family update` · `agy-family uninstall` — 手动同步 / 一键升级 / 彻底卸载

#### T3 Code、Orca、Paseo 和其他 ACP 客户端

请在**实际运行 `agy acp` 并保存会话库的电脑**上加入家庭组。使用 WSL 或远程主机时，在对应环境里安装。普通加入会启用自动同步，已有成员可以运行 `agy-family hook on`，然后重启已有的客户端会话。每轮对话结束时，`Stop` 钩子把用量放入同步队列，发送间隔由看板控制。

| 客户端 | 用量来源 | 接入方式 |
| --- | --- | --- |
| Paseo、Zed、JetBrains 等使用默认 `agy acp` 的客户端 | CLI | 沿用官方 CLI 的会话库和全局钩子，同一份记录只计一次。 |
| Orca | Orca | 扫描桌面目录和 `~/.orca/agy-sessions`，兼容 `ORCA_USER_DATA_PATH` 和 `ORCA_USER_DATA`。支持全局钩子的会话可自动上报。绑定邮箱时默认跳过，授权方式见下文。 |
| T3 Code | T3 Code | 在已有的独立账号目录安装 `agy-family-sync` 插件。自定义路径时保持 `T3CODE_HOME` 一致。新增实例后运行一次 `agy-family sync` 补装。 |
| 独立 ACP | ACP | 自动识别 `~/.gemini/antigravity-acp`、`GEMINI_HOME` 下的会话库和 `ANTIGRAVITY_HOME` 指向的数据目录。独立配置可按下面的命令登记。 |

**Orca 账号授权**　同一会话可能跨账号使用，数据库没有逐步记录历史邮箱。仅当本机 Orca 专用家庭账号时，运行 `agy-family trust-hosted orca`，只允许能核实登录邮箱匹配的 Orca 库。多家庭可追加 `--group <组名或序号>`。用 `agy-family trust-hosted off` 恢复默认并在下一次同步清除未发送的 Orca 重试记录，已入库统计保留。旧的 `trust-hosted on` 和单次 `sync --trust-hosted` 还会信任身份未核实的 Orca、T3 和 ACP 库，仅适合这些客户端都专用家庭账号的设备。

**登记独立配置**　将下面的示例路径换成客户端传给 `agy acp --gemini-dir` 的绝对路径。默认检查其中的 `antigravity-cli/conversations` 和 `antigravity-acp/conversations`。若客户端另设 `--app-data-dir`，在 `acp add` 后追加相同参数，指向包含 `conversations` 的目录。可传绝对路径，或相对于该配置目录的路径。

```sh
agy-family acp add "/path/to/agent-profile"
agy-family acp list
agy-family sync --dry-run --no-probe
```

- 登记只保存在本机。已启用 Hook 时，独立配置使用只包含 `Stop` 的插件，不修改原有 `config/hooks.json`，不提供发送前拦截或 `/family` 指令。加 `--no-hook` 可只登记扫描目录。用 `agy-family acp remove "/path/to/agent-profile"` 取消登记，保留会话和登录文件。
- `agy-family hook status` 查看已安装的插件数量，`agy-family doctor --offline` 排查未安装的实例或上次跳过的会话库。插件冲突、只读配置或客户端不执行钩子时，可在后端保持 `agy-family sync --watch --no-probe` 运行。`agy-family hook off` 移除未经修改的托管插件。
- 绑定模式下，明确使用 API Key 或其他账号的托管库不会计入。客户端在本机记录已观察到的切号时段，防止切回家庭号后把期间的用量补报。两次扫描之间发生又切回的登录变化无法从历史库准确还原，建议分账号使用不同配置。

#### 哪台设备没有同步

展开成员的「设备诊断」，分别查看用量截至时间、最近完整采集、成功上传、触发方式和该设备提交的已核验额度读数。请求前检查与策略接收时间由客户端在下次成功同步时上报，缺少记录时显示「未知」。新增字段只包含时间和预设触发方式。

设备在线表示近期有联系。同步间隔控制上报频率，`Stop` 依赖对话结束事件，`sync --watch` 依赖常驻进程。用 `agy-family doctor --offline` 在对应设备核对最近记录。只有执行 `PreInvocation` 的入口支持发送前拦截，单独的 `Stop` 插件只负责同步。

#### 升级后仍显示旧版本

在受影响的设备上运行 `agy-family --version` 和 `agy-family sync --no-probe`。升级时，新版会接管已启用的 Stop 同步队列，保留待传用量。可以用 `agy-family doctor --offline` 检查队列。请保留本地账本和队列文件。

如果 `agy-family sync --watch` 是用 v0.7.31 或更早的版本启动的，升级后请用原参数重启一次。新版启动的常驻同步会在下次定时同步时加载更新。

同一设备刚用新版完成前台同步后，看板可能收到旧版后台进程的迟到上报。符合条件的首次上报仅作普通记录。重复回退或手动降级仍会告警，最低版本要求始终生效。

#### 旧版 IDE 在线但用量不再更新

v0.7.27 至 v0.7.30 可能把旧版 IDE 的用量留在本机。更新后，当桌面端没有有效登录时，客户端使用 `Antigravity/User/globalStorage/state.vscdb` 的账号核对 `~/.gemini/antigravity/conversations`。独立的 `Antigravity IDE` 只核对 `antigravity-ide` 的会话。两端登录不同账号时，各自核算。

先运行 `agy-family sync` 和 `agy-family doctor --offline`。新用量会按核实的账号同步。旧记录没有逐轮账号标记，待确认部分默认留在本机。请保留原会话库与本地账本，按以下顺序操作。

1. 用 `agy-family sync --recover-legacy-ide --dry-run` 预览。终端会显示本次可补报轮数，JSON 显示同步后的小时累计值。
2. **只有确认待补报时段全部使用该家庭账号后**，才运行 `agy-family sync --recover-legacy-ide`。用过个人号或无法确认时，继续普通同步即可。

多家庭在两条命令中都加 `--group <组名或序号>`，每次只选一组。默认回看 31 天，补报遵守成员起计时间。仅可补报仍有本地会话可核对的旧版待确认增量。已清理的会话、旧版本已合并到个人排除量且无法区分来源的记录，都无法由此命令恢复。

#### 清理本地旧对话

服务端会保留已上报的用量。完整扫描确认移除的是已同步的历史会话时，只记普通审计信息，不增加风险数或推送告警。当前小时回退、会话内部异常缩减、同步不完整等情况仍按原风控规则处理。首次采集前已删除的内容无法恢复。

#### 分叉后历史用量暴涨怎么办

桌面版、独立 IDE 和 CLI 分别在本机识别分叉。复制的历史步骤只计一次，分叉后新增的步骤正常计入。步骤指纹留在本机。

从旧版升级时，先更新家庭看板（Cloudflare 需应用 `0020_native_fork_dedup.sql`，Node.js 启动时自动迁移），再更新成员端的 `agy-family`。保留原始会话文件，在受影响的设备上运行 `agy-family sync --full --no-probe`，默认覆盖最近 31 天。看板会一次性校正能核实的重复用量和参考金额。文件数减少、有降级记录或重复量不足以解释差额时，原有统计仍受保护。

#### 客户端什么时候调用官方 `agy`？

官方客户端传来的 statusLine 可以直接提供余额。对话结束后若读数缺失或过期，后台也可能启动 `agy` 读取状态；核验登录身份、手动刷新和领取看板刷新请求也可能调用它。`agy-family sync --no-probe` 仅让这一次同步使用现有读数，后续 Hook 仍照常工作。

为区分家庭号与个人号，客户端可能在本机读取登录状态、OAuth 文件或系统凭据中的身份信息。看板会收到账号校验结果、必要的摘要、用量和额度等数据，**不会收到 Google 令牌**。用 `agy-family doctor --offline` 检查各端账号状态，用 `agy-family sync --dry-run` 预览成员上报内容。项目无法保证第三方账号的风控结果。

#### 按固定账期分摊月费

管理员在「家庭组管理 → 月费结算」设置月费、币种和每月起始日，开启「本期预计应摊」并保存。**所有有权查看看板的人都能看到预估金额**。月费和币种也用于成员表的筛选分摊，起始日同时用于月度消费上限。每月可选 1 到 31 日，短月取月末。选 19 日即从看板时区当月 19 日零点算到下月 19 日零点，不含结束时刻。

- 展开「本期预计应摊」查看全组金额、成员占比和预计应摊。按用量小时桶的起始时间归期，包含所有来源。用输入、输出及缓存读取的模型参考价计算权重，配额倍率和周池重置不参与计算。成员表的筛选分摊和原有 CSV 继续跟随日期与客户端筛选。
- 按未舍入的权重分配整分或整日元。余数较大者优先，余数相同按成员 ID 排序。占比另行分配到 0.01%。全组无可计价用量时保留未分摊状态。
- 设备在线只说明最近联系过。用量上报落后超过一个同步间隔，或缺少用量截止时间时，本期提示待同步。账期结束后会按实际结束时间核对覆盖。即使已有近期上报，仍应检查设备是否遗漏较早的用量。
- 管理员在「历史账单」选择已结束的账期，先核对月费、参考价、设备覆盖及补传，再点「确认并冻结账单」。确认前采用当前设置和仍保留的用量。成员中途停用仍保留已上报用量，删除成员会清除其原始用量，建议先结算再删除。修改账期起点或时区后，系统会跳过与已确认账单重叠的账期。
- 已确认账单只读，保留必要的成员标识、当期权重、分摊金额、覆盖摘要及确认时间。管理员可导出 CSV。后续改价或成员退出不会重算。原始数据保留期内若有补传或删改，会提示人工核对，差额不会转入下一期。系统不收付款。

#### 官方在同一周内重置额度

订阅看板的「本周期」按 Gemini 和 Claude 各自的周池起点统计，优先采用本轮标记的起算时间，否则按下次重置时间往前推 7 天。没有可用的周池起点时沿用月度周期。月度消费上限和 AI Credits 的计算保持原有周期。

看板可识别部分余额回升，管理员也可以手动标记周池重置时间。若重置发生在小时中途，系统按设备、来源和模型扣除重置时已收到的累计值。例如重置前报了 100 步，同小时累计到 105 步，新周期只计 5 步，历史总量仍为 105 步。

「历史用量快照」按周累计已记录的各轮用量。已识别的 Ultra 和 Pro 套餐按每轮 20x 和 5x 换算展示，未知套餐显示百分比。反向分配建议按每轮平均用量计算。此前已被旧版覆盖的分段不会自动恢复。核对提示条可以在本轮关闭，重置或核对原因变化时会重新显示。

服务端临时保存累计读数和接收时间偏移，定期清理超过 15 天的读数。升级前缺少读数、首次离线补传跨过重置时刻，或极密集上报被合并时，拆分只能估算。小时内拆分依赖 [0025](./packages/worker/migrations/0025_quota_checkpoints.sql) 引入的读数。

#### 周池预计何时用尽

展开「周池预测」，查看 Gemini 和 Claude 各自的日均消耗、预计提前用尽时间或重置前预计消耗。进度按本轮全部掉额和经过时间推算，切换图表日期不会改变样本。读数需有效且本轮至少已过 6 小时、消耗至少 5 个百分点。

整池估值按当前模型组合，用已归因用量除以已归因的消耗百分点再乘以 100。参考费用、加权费用和 Tokens 分开显示。已归因消耗需至少 5 个百分点且覆盖总消耗的 80%，设备待同步或读数与用量对不上时会显示原因。成员详情按剩余份额和剩余天数估算日均加权预算，不足一天时显示余下时段预算。预测只供规划，不影响份额、锁定或告警。

#### 只使用 IDE 时如何同步双池额度

成员用绑定了家庭邮箱的邀请加入即可。管理员可在部署向导中绑定主号，也可以在已经关联看板的电脑上运行 `agy-family master bind`。**只要 IDE 已经提供可用并已登录的官方 `agy`，就不用单独安装 CLI 或额外的额度工具。** 只绑定主号、没有加入成员席位的电脑也支持对话结束后同步。

| 使用情况 | 操作 |
| --- | --- |
| 只用 IDE | 正常对话。对话结束触发同步，客户端按需读取官方 [statusLine](https://antigravity.google/docs/cli/statusline/)，不会发送模型提示词。 |
| 经常切换账号，或本机 `agy` 尚未登录 | 可选运行一次 `agy-family login`，按官方 [Google 登录流程](https://antigravity.google/docs/install/?tab=cli) 选择已绑定的家庭账号。管理员和成员都可以用。 |
| 想立刻核对余额 | 运行 `agy-family sync --refresh-quota`（同步全部已加入组与已绑定主号）。仅刷新主号用 `agy-family master sync`（默认仅当前活跃且已明确绑定的看板；多看板需加 `--group <组名>` 或 `--all`）。建议使用 `agy` 1.5.28+，以便在 [`agy usage --json`](https://antigravity.google/docs/cli/commands/usage/) 前后核对登录账号。 |
| 找不到额度 | 运行 `agy-family master status` 检查登录状态、各窗口采集时间、来源和上次刷新结果。账号不一致或出现 `#3501` 时，先在官方客户端核对账号和套餐。 |

**切到个人号后继续查主号额度**。在绑定主号的电脑上运行 `agy-family login`，用主号授权一次。此后刷新优先使用与绑定邮箱匹配的独立授权。IDE 和日常 CLI 可以继续使用个人号，个人号用量仍按原规则排除。只在 IDE、`agy` 或旧预览版登录过的用户，如需这项能力，也要单独授权一次。此前的登录信息不会自动复制。

- `agy-family login --status` 显示脱敏邮箱和授权状态。若授权过期，重新运行 `agy-family login`。选错账号或取消登录会保留已有授权。
- `agy-family logout` 删除本机独立授权，保留 IDE 和日常 CLI 的登录。多个账号时用 `agy-family logout --email <邮箱>` 或 `agy-family logout --all`。本地删除不会撤销 Google 端的授权。
- 独立授权需要支持隔离存储的官方 `agy` 1.5.28+。这一做法参考了 [T3 Code 的账号隔离方案](https://github.com/pingdotgg/t3code/issues/41973)。若无法确认隔离，程序会停止授权。官方 `agy` 在 `~/.config/agy-family/quota-profiles/` 下保存和刷新登录凭据。该目录含敏感文件，请勿分享或同步到其他设备。程序不保证文件在磁盘上加密，看板不接收 Google 凭据。

客户端会检查 `~/.gemini/bin`、`~/.local/bin`、Windows 的 `%LOCALAPPDATA%\agy\bin` 和 `PATH` 等位置，也可以用 `AGY_BIN` 指定官方可执行文件的绝对路径。Windows 使用 `agy.exe` 和 PowerShell/ConPTY，macOS 优先使用系统 `expect`，其他 POSIX 环境使用 Python 3。对话结束时若额度缺失、已重置或超过 15 分钟，客户端可尝试探测 statusLine，常规探测间隔至少 10 分钟。手动刷新和看板请求单独处理。

管理面板的「主号订阅 → 请求主号刷新」会发出一条有效期为 10 分钟的请求，由允许探测且绑定该主号的设备在下一次常规同步时领取。看板只接收额度和状态，不接收 Google 令牌。升级旧部署时请同时升级服务端，Cloudflare 部署需应用最新 D1 迁移，Node.js 自托管会自动升级数据库。

Gemini 和 Claude 的 5 小时、每周额度分别保留采集时间。某项读数缺失时，不会自动补成 100%。超过 2 小时或来源待核验的旧读数只供参考，不会据此自动锁定。若只有桌面 App、IDE 未提供可用的 `agy` 或官方账号无权查看额度，仍可同步用量，由已核验成员补充共享额度。管理员也可从官方界面核对后手动录入，例如 `agy-family master set --tier Pro --gemini-weekly 68 --3p-weekly 42`，数字为剩余百分比。

### 4. 让 AI 帮你部署与管理（Agent Skill）

一行安装到 Antigravity / Claude Code / Codex / Cursor（[`skills/agy-family/SKILL.md`](./skills/agy-family/SKILL.md)）：

```sh
npx skills add xy-tuoren/agy-family
```

装好后直接对 AI 说「帮我部署 agy-family 看板」或「帮我邀请新成员」即可。

---

## 常见问题（FAQ）

### 1. 不走中转反代，是不是全靠成员自觉？有人换没装插件的电脑偷用怎么办？

成员通过官方客户端直接连接 Google。看板不代理模型请求，未安装客户端的设备无法在发送前被拦截。

实际拼车里靠两层机制兜底：

- **已安装的设备**　启用 `auto-lock` 且 Hook 正常运行时，本地 `PreInvocation` 可以在发送前拦截。锁定后若再次收到新增用量，可能触发 `lock.bypassed`。本地暂存和服务端高水位能保留已记录的用量，无法找回首次扫描前已删除的记录。
- **未登记的设备**　官方余额变化与用量上报差距较大时可能触发 `quota.unattributed`。网络延迟、设备离线和换号也可能造成差距，告警不能证明具体成员违规。数据不齐时，暂估份额可能偏高。担心误锁可在后台开启「用量同步核实后再自动锁定」。

### 2. 一台电脑登录多个 Google 账号（或同时加入多个家庭组），统计会串账吗？

日常多账号切换和多端并存已经做了拆分处理，同时也有明确的适用边界：

- **同设备「家庭号 ↔ 个人号」来回切换**：邀请绑定家庭邮箱（SHA-256 哈希）后，客户端通过本地增量账本（`account-ledger.json`）按轮记录水位。就算在同一个小时内先用家庭号、再切个人号，个人号期间的增量也会记入排除项扣除，切回家庭号后继续正常累计。
- **桌面端、IDE 与 CLI**　多家庭或多端并用时，身份不明的增量会留在本机账本，手动同步或预览会提示。之后登录家庭号只计新增长的用量，无法核实的历史用量可能少计。CLI 同一轮迟到的 statusLine 可以确认最近 5 分钟内计数未变的步骤。用 `agy-family doctor --offline` 可查看各端匹配状态。
- **一台电脑加入多个不同家庭组**：`agy-family join` 支持不同绑定邮箱的多家庭组共存，每组拥有独立状态目录与账本；配合 `agy-family login` 的隔离授权（`quota-profiles/`），日常切在个人号时后台也能正常刷新家庭组额度。
- **客观局限**：官方本地会话数据库的 `steps` 表没有在每一步里记录邮箱，账号归属依赖每轮对话结束（`Stop` / `statusLine`）时的实时登录状态。如果在禁用 Hook 的情况下离线频繁来回切号，或第三方客户端没有触发同步，无法事后从历史旧库中反推每一步属于哪个账号。

---

## 更多选项与说明

<details>
<summary><strong>更多部署方式（Cloudflare 网页按钮 · <code>docker run</code> · Node.js 裸机 · 免 npm 脚本）</strong></summary>

- **Cloudflare 网页一键部署**（零命令行）：点击下方按钮，按提示设置 `AGY_FAMILY_ADMIN_KEY` 即可上线，之后可用 `agy-family host link` 关联本地 CLI。

  [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xy-tuoren/agy-family)

- **直接 `docker run`**（前置反代设 `TRUST_PROXY=1` 或 `cloudflare`；仅确认直接暴露公网端口时才改 `BIND_HOST=0.0.0.0`）：
  ```sh
  export AGY_FAMILY_ADMIN_KEY="$(openssl rand -hex 32)"
  docker run -d --name agy-family --restart unless-stopped \
    --cap-drop ALL --security-opt no-new-privileges \
    -p 127.0.0.1:8787:8787 \
    -e AGY_FAMILY_ADMIN_KEY \
    -e BOARD_TITLE="Antigravity 家庭组" \
    -e PUBLIC_BASE_URL="https://family.example.com" \
    -e TRUST_PROXY=1 \
    -v agy_family_data:/data \
    ghcr.io/xy-tuoren/agy-family:latest
  ```
- **Node.js 22 裸机直跑**（免 Docker，使用内置 `node:sqlite`）：
  ```sh
  npm i -g agy-family
  agy-family serve --port 8787
  ```
- **macOS / Linux 免 npm 脚本加入**（支持 `AGY_FAMILY_VERSION` 与 `AGY_FAMILY_SHA256` 校验）：
  ```sh
  curl -fsSL https://raw.githubusercontent.com/xy-tuoren/agy-family/main/scripts/install.sh | bash -s -- "agyfam://join?d=..."
  ```
- **同一台 VPS 管理多个家庭**　每个家庭运行独立实例，分别配置数据库、管理员密钥、查看口令和公开地址。用 [Compose 模板](./examples/compose.families.yml) 和 [环境变量示例](./examples/.env.example) 一次管理两组。仓库根目录下执行以下命令。首次配置时为四个密钥分别生成随机值，把两个 URL 改为自己的 HTTPS 地址。
  ```sh
  cp -n examples/.env.example examples/.env
  chmod 600 examples/.env
  # 编辑 examples/.env，可用 openssl rand -hex 32 分别生成各项密钥
  docker compose -p agy-families --env-file examples/.env -f examples/compose.families.yml config -q
  docker compose -p agy-families --env-file examples/.env -f examples/compose.families.yml up -d
  ```
  将两个独立主机名分别反代至 `127.0.0.1:8787` 和 `127.0.0.1:8788`。同一主机名不同端口会[共享 Cookie](https://www.rfc-editor.org/rfc/rfc6265.html#section-8.5)，本项目的会话路径为 `/`。使用两个子域名，避免共用域名下的端口或子路径。已有部署请保留原 Compose 项目名与数据卷，直接换项目名会切换到新卷。升级时在同一命令下先执行 `pull` 再执行 `up -d`。
- **无桌面 Linux / VPS 主号采集**　使用专用系统用户和持久化的主目录。安装 Node.js ≥ 22.13、官方 `agy` ≥ 1.5.28 以及 `agy-family`。每个家庭先绑定再登录，第二个家庭也能通过本机的账号校验。用官方登录流程完成授权，如有需要可用 SSH 转发回调端口。
  ```sh
  agy-family host link --name family-a --url "https://a.example.com" --admin-key "$ADMIN_KEY_A"
  agy-family master bind --group family-a --email "master-a@example.com" --no-hook --no-probe
  agy-family login
  agy-family master sync --group family-a --refresh
  agy-family master status --group family-a --no-probe
  ```
  请在当前终端单独设置 ADMIN_KEY_A，勿写进定时任务。首次检查成功后，可在同一用户的 crontab 配置下例。先用 `command -v node agy agy-family` 确认目录，按需调整 PATH。显式指定组名，避免 `host use` 切换时改投其他看板。
  ```cron
  PATH=/usr/local/bin:/usr/bin:/bin
  */20 * * * * umask 077 && agy-family master sync --group family-a --refresh >> "$HOME/.config/agy-family/collector-a.log" 2>&1
  ```
  第二组替换组名、域名、管理员密钥、邮箱和日志名，可错开刷新时间。采集机不需要 `join`，不占成员席位，主号同步不扫描对话。仅在采集机保留 `~/.config/agy-family/`，不要把独立授权挂到看板容器。授权失效后重新运行 `agy-family login`，升级可用 `agy-family update --no-hook`。

</details>

<details>
<summary><strong>多家庭组与进阶管理命令</strong></summary>

```sh
agy-family deploy --self --member "组长" --email "master@gmail.com" # 非交互部署
agy-family ls                           # 查看全部托管/加入的家庭组
agy-family host show [--reveal-key]     # 查看当前托管看板信息
agy-family host use <组名或序号>         # 切换当前默认托管的家庭组（不改变各板主号绑定）
agy-family open <组名或序号>             # 免密打开指定看板
agy-family open --link                  # 生成 5 分钟单次手机临时链接
agy-family master bind [--group <组名>] # 按托管看板绑定主号额度来源（同邮箱跨板需 --force）
agy-family master sync [--group <组名>|--all] # 手动同步主号（默认仅当前活跃已绑定板）
agy-family master unlink [--group <组名>|--legacy|--all] # 移除指定板主号绑定（保留他处引用的授权）
agy-family update --server              # 管理员同时升级本地 CLI 与云端看板
```

> **双主号与双独立看板**：同一管理员可在同一台设备上管理两套独立家庭看板，`master.json` 按看板 URL 分别保存主号绑定，不合并任何两个家庭的数据；顶层兼容镜像仅跟随当前活跃宿主（活跃板未绑定时省略）。旧版 v1 未定锚绑定在单看板下自动兼容（仅匹配该唯一宿主 URL，且支持 `master unlink --group`）；未确认的 v2 无宿主记录（`unscopedOrigin: "no-host"`）在链接宿主后需显式确认（不自动投递），若升级时存在多个看板，旧绑定也会冻结为待确认状态（即使后续 `host unlink` 删剩 1 组也不会自动改投），需运行 `agy-family master bind --group <组名>` 或 `agy-family master unlink --legacy`。多宿主下无参 `master unlink` 在存在多条绑定或唯一绑定不属于当前活跃板时会拒绝并提示显式选择；同时传入指向不同看板的 `--group`/`--host` 与 `--url` 会在副作用前拒绝。替换已有主号（含单宿主旧版隐式绑定）或使用 `--force` 跨板迁移时，会在请求 `overview` 前固定宿主与绑定快照，并在探后发送前及提交前复核；须先获得目标看板接受依据（`overview` 确认管理员匹配，或额度上传返回成功）；当 `overview` 已确认管理员匹配时即使无本地额度也可完成替换，但若未获管理员匹配且无法通过额度上传验证，或账号明确不符、上传返回 409，会保留原有绑定、本机授权与 `pending` 刷新状态（但已发出网络的 HTTP 请求无法撤销）。`host unlink`（支持 `--group`）会同步移除该板的主号关联与节流状态，但保留仍被其他绑定或成员席位使用的 `quota-profiles/` 授权；成功替换已有主号时也会清理不再被引用的旧授权与缓存槽位。

</details>

<details>
<summary><strong>隐私保护与防篡改原理</strong></summary>

- **本地处理**　只读解析本机 `conversations/*.db`（含 `.db-wal` 实时帧与压缩历史），提取时间桶、模型、Token 与参考金额。额度查询由本机官方 `agy` 处理，Google 凭据不会上传到看板。
- **切号自动免计**　绑定邮箱后，客户端用 SHA-256 摘要核对账号。已识别的个人号增量会被排除，同时使用家庭号的其他客户端仍可正常上报。
- **超额拦截与按池子分模型放行**：后台开启 `auto-lock` 或手动锁定后，客户端 `PreInvocation` Hook 在发给模型前 0-Token 拦截并显示恢复倒计时（主号/管理员默认豁免，切回非家庭组号自动放行，`/family` 始终可用）；双池订阅模式下若仅单池（如 Claude）超额，显式切回仍有额度的 Gemini 模型直接放行。 锁定期间收到的增量会按锁定范围核对。
- **多层防篡改**　常规同步用 `MAX()` 保留已上报的最高值。看板还提供匿名会话级里程表（抓 `session.wipe` 删记录）、14 天跨时段掉额交集排查、**单人活跃时段掉额换算率对比**（`rate.underreport` 辅助排查按比例缩水上报）、协同额度离群拦截（`quota.outlier`）、设备指纹尾号 `#xxxx` 以及逐设备版本落后提醒与最低版本门禁（`426` 拒收旧版并给出恢复指引）。
- **减少重复写入**　常规同步只发送有变化的小时统计，D1 批量写入。实际开销取决于活跃设备数、模型数量和同步频率。

</details>

<details>
<summary><strong>项目结构与本地开发</strong></summary>

```text
packages/
├── core/          # 零依赖只读 SQLite+Protobuf 解析、定价、小时桶聚合、额度读取
├── server-core/   # 共享服务端（API + 明/暗中英看板 + 管理后台 + Webhook）
├── worker/        # Cloudflare Workers + D1 适配层
├── server-node/   # Node.js >=22.13 内置 SQLite 服务端
└── cli/           # 统一零依赖 CLI
skills/
└── agy-family/    # 标准 Agent Skill（SKILL.md + REFERENCE.md）
```

```sh
npm test                 # 运行全部单元、集成与 D1 适配测试
HOST=127.0.0.1 npm run serve
```

</details>

---

## 欢迎贡献（PRs Welcome）

用着哪里不顺手、遇到平台兼容问题，或者有顺手的小改进，都非常欢迎直接[提交 PR](https://github.com/xy-tuoren/agy-family/pulls) 或[开 Issue](https://github.com/xy-tuoren/agy-family/issues)！

- **小修复 / 体验优化**：直接 Fork 提 PR 即可（尽量一个 PR 聚焦一件事），AI 辅助修改并测过的 PR 同样欢迎。
- **较大功能或表结构改动**：建议先开 Issue 简单对齐方向，避免返工。
- **合入前只需跑通 `npm test`**，无需手动改版本号或 `CHANGELOG.md`；合并时会保留原作者提交记录与贡献者标记。
- 详细说明与项目边界（零依赖、隐私红线、D1 免费层友好）见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 反馈、鸣谢与开源协议

- 遇到问题或有建议欢迎[提 Issue](https://github.com/xy-tuoren/agy-family/issues)，如果对你的家庭组有帮助欢迎点个 ⭐ Star！
- 感谢 [LINUX DO](https://linux.do/) 社区各位佬友及所有参与贡献的朋友。
- 采用 [MIT](./LICENSE) 协议完全开源。

## Star History

<a href="https://www.star-history.com/#xy-tuoren/agy-family&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=xy-tuoren/agy-family&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=xy-tuoren/agy-family&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=xy-tuoren/agy-family&type=Date" />
 </picture>
</a>
