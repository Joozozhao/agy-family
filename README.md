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
> 每位成员在本机装一个零依赖客户端，只读取本地**纯数值统计**（时间、模型、Token、参考金额）汇总到你们私有的看板里，把**每人用了多少、占共享池几成、有没有超过约定份额**算得明明白白；还可在后台开启**超额自动中断**，成员用超后在发往模型前直接拦截请求并给出剩余恢复时间；**绝不上传任何聊天内容、代码或账号密码**。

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
- **担心监控工具偷看隐私 → 只传纯数字，随时可自查**：仅只读提取时间桶、模型、Token 和参考金额，**绝不上传提示词、回复、代码、文件路径或 Google 凭据**，随时运行 `agy-family audit` 核对原始上报 JSON。
- **切号混算 / 删记录少报 / 绕过拦截 → 自动免计 + 防篡改对账**：切到非家庭组 Gmail 自动暂停上报避免误算；服务端高水位锁定绝不少算，内置删记录检测、跨时段异常掉额归因、绕过锁定告警（`lock.bypassed`）与逐设备版本门禁（`426` 恢复指引）。
- **不想专门花钱买服务器 → 零成本私有部署**：零依赖单包，可直接跑在 **Cloudflare Workers + D1 永久免费层**，也支持 **Docker / Node.js SQLite** 自托管。

---

## 超额自动中断（客户端请求拦截）

除用量统计与群提醒外，`agy-family` 还支持在成员用超约定份额时**直接中断后续模型请求**，防止单人把整周共享额度耗光。

- **开启方式**：打开看板右上角 **「家庭组管理」→「配额与规则」→「超额处置策略」**，按需选择：
  1. **仅提醒（默认）**：看板标红并推送 Webhook 提醒，不阻断对话。
  2. **手动锁定**：管理员在成员列表按需一键「锁定 / 解锁」指定成员。
  3. **超额自动锁定（`auto-lock`）**：成员超出个人配额后，客户端在发出模型请求前自动中断，不消耗额外额度。
- **被中断时的客户端提示示例**：
  > 🔒 agy-family 已拦截本次请求：本轮家庭组 Gemini 共享额度已超出约定上限（已用个人限额 172.5%，占共享池 34.5% / 分配份额 20%），已按管理员策略自动暂停 Gemini 模型。预计 6d3h 后自动恢复。当前 Claude 池仍有可用额度，请显式切换为 Claude 模型即可继续使用（或切换到非家庭组 Google 账号，输入 `/family` 查看详情）。
- **核心机制**：
  - **按模型池独立中断**：双池模式下，仅 Gemini 超额只拦 Gemini，切换到仍有额度的 Claude 池可正常继续（反之亦然）。
  - **即时解锁与自动恢复**：主号周额度重置后自动恢复；管理员在后台调高该成员限额或点击解锁后，下一条消息即时核验放行，同时看板顶部会向成员本人展示锁定状态与恢复倒计时。
  - **新一周的待核对用量**：还有设备未同步时，Gemini 和 Claude 周池分别估算。若本周全员核实的消耗不足 5 个百分点，服务端可参考同一家庭、同一套餐、同一池上一周期的可信费率。无法解释的掉额暂不摊给成员，补传后重新计算。若本周尚无核实水位且无可用历史样本，仍按已上报用量分摊，进度可能偏高。每池只保留一份内部样本，包含重置时间、套餐、活跃成员 ID 和每个百分点的参考费用。升级时不从旧数据补建样本。服务端按池核对观测时间，迟到或同一时刻重放的套餐变化和余额回升不会清除较新的样本。
  - **设备未同步时的自动锁定**：默认情况下，若暂估超额且已上报用量较大，系统会先锁定，其他成员补传后若不再超额则自动解除。更担心误锁？在「配额与规则 → 超额自动锁」开启「用量同步核实后再自动锁定」（`autoLockRequireFullSync`，默认关闭）。订阅模式下，暂估超额只提醒并显示待同步成员，Gemini 和 Claude 分别核实。设备长期离线可能推迟该池的锁定；手动锁和独立费用上限不受影响。
  - **安全豁免与防绕过**：家庭组管理员默认豁免，成员切回非家庭组个人 Google 账号自动放行，`/family` 指令始终可用；如果有人手动移除或禁用本地 Hook 硬用，3 分钟宽限期后服务端会记录高危 `lock.bypassed` 审计事件并推送 Webhook 告警。

---

## 快速上手（需 Node.js ≥ 22.13）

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

### 3. 成员：一行加入（之后自动同步）

```sh
npm i -g agy-family
agy-family join "agyfam://join?d=..."
```

加入后每轮对话自动同步，并可在 **Antigravity 2.0 桌面端 / IDE / `agy` CLI** 中 **0 Token** 使用 `/family` 指令：

- `/family`（支持 `7d` / `cycle` / `30d`）— 查看排行与个人额度进度
- `/family open` — 免密打开网页看板
- `/family audit` — 查看最近一次上报的原始 JSON（验证无隐私）
- `/family sync` · `agy-family update` · `agy-family uninstall` — 手动同步 / 一键升级 / 彻底卸载

> **已绑定 Google 账号的成员（Orca 说明）**：由于 Orca 的会话库不记录逐条步骤的历史账号归属且不触发 CLI Stop 钩子，绑定模式下**默认跳过 Orca 用量**（即使目录里存在本地 OAuth 凭据文件，也不会自动放行），以防同会话切换个人号时混报。若你在这台设备上**仅用家庭账号**使用 Orca，可显式运行 `agy-family trust-hosted on`（或单次 `agy-family sync --trust-hosted`）计入；随时可运行 `agy-family trust-hosted off` 关闭，下次同步会自动清理遗留的未发送 Orca 重试/重放记录（已入库的历史统计保留，且 `v0.7.12+` 升级切换默认排除时服务端自动一次性平滑重设基线，不误报删库）。其他来源与未绑定成员不受影响。

#### 分叉后历史用量暴涨怎么办

桌面版、独立 IDE 和 CLI 分别在本机识别分叉。复制的历史步骤只计一次，分叉后新增的步骤正常计入。步骤指纹留在本机。

从旧版升级时，先更新家庭看板（Cloudflare 需应用 `0020_native_fork_dedup.sql`，Node.js 启动时自动迁移），再更新成员端的 `agy-family`。保留原始会话文件，在受影响的设备上运行 `agy-family sync --full --no-probe`，默认覆盖最近 31 天。看板会一次性校正能核实的重复用量和参考金额。文件数减少、有降级记录或重复量不足以解释差额时，原有统计仍受保护。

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

客户端会检查 `~/.gemini/bin`、`~/.local/bin`、Windows 的 `%LOCALAPPDATA%\agy\bin` 和 `PATH` 等位置，也可以用 `AGY_BIN` 指定官方可执行文件的绝对路径。Windows 使用 `agy.exe` 和 PowerShell/ConPTY，macOS 优先使用系统 `expect`，其他 POSIX 环境使用 Python 3。后台只在对话结束且数据缺失、已重置或超过 15 分钟时尝试采集，尝试间隔至少 10 分钟。`sync --watch` 不会定时查询 Google。`--no-probe` 只使用已有额度。

管理面板的「主号订阅 → 请求主号刷新」会发出一条有效期为 10 分钟的请求，由绑定主号的设备在下一次常规同步时领取。看板只接收额度和状态，不接收 Google 令牌。升级旧部署时请同时升级服务端，Cloudflare 部署会应用 `0019_quota_windows.sql`，Node.js 自托管会自动升级数据库。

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

Antigravity 成员都是用各自的 Google 官方客户端直连 Google 服务器。为了不触碰 Google 封号红线、也不让车主看到成员的代码和聊天内容，`agy-family` 不做中间人反代——这意味着如果某台陌生设备根本没装客户端，确实没法在它发请求前直接拦住。

实际拼车里靠两层机制兜底：

- **已登记设备不靠自觉**：开启 `auto-lock` 后，超额成员在发出请求前会被本地 `PreInvocation` Hook 直接中断；手动禁用或移除 Hook 硬用会触发 `lock.bypassed` 告警；本地删对话或“用完即删”有步级摘要暂存、会话水位和服务端 `MAX()` 保护。
- **未装客户端偷用会被官方总表对账抓出来**：看板同时对齐 Google 官方 5h / 周池的真实剩余百分比。一旦有人在未登记设备上消耗共享额度，官方池掉额与全组上报对不上时，服务端会生成 `quota.unattributed`（未归因掉额）告警，把这部分不明消耗单独剥离（**不会摊给老实上报的成员，也不会误锁他人**），并按当时谁离线、谁切号暂停、谁在线 0 上报列出排查范围。在最多 6 人的家庭组里，未登记消耗很容易定位，车主核实后直接从 Google 家庭组移除即可。

### 2. 一台电脑登录多个 Google 账号（或同时加入多个家庭组），统计会串账吗？

日常多账号切换和多端并存已经做了拆分处理，同时也有明确的适用边界：

- **同设备「家庭号 ↔ 个人号」来回切换**：邀请绑定家庭邮箱（SHA-256 哈希）后，客户端通过本地增量账本（`account-ledger.json`）按轮记录水位。就算在同一个小时内先用家庭号、再切个人号，个人号期间的增量也会记入排除项扣除，切回家庭号后继续正常累计。
- **桌面端 / 2.x IDE / `agy` CLI 同时登录不同账号**：按 `desktopApp`、`ide`、`cli` 分端独立识别当前登录账号，一边登个人号、一边登家庭号不会互相覆盖。
- **一台电脑加入多个不同家庭组**：`agy-family join` 支持不同绑定邮箱的多家庭组共存，每组拥有独立状态目录与账本；配合 `agy-family login` 的隔离授权（`quota-profiles/`），日常切在个人号时后台也能正常刷新家庭组额度。
- **客观局限**：官方本地会话数据库的 `steps` 表没有在每一步里记录邮箱，账号归属依赖每轮对话结束（`Stop` / `statusLine`）时的实时登录状态。如果在禁用 Hook 的情况下离线频繁来回切号，或使用不记录账号归属且无 Hook 的第三方客户端（如默认已排除的 Orca），无法事后从历史旧库中反推每一步属于哪个账号。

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
- **单台 VPS 部署多个独立家庭看板（推荐替代单实例多租户）**：为了保证每个家庭的数据库、`AGY_FAMILY_ADMIN_KEY` 与会话 Cookie 物理隔离、零串库风险，单台 VPS 可在 `docker-compose.yml` 中共用同一镜像起多个服务（各自独立数据卷与端口，反代绑定不同域名/子路径），升级时一次 `docker compose pull && docker compose up -d` 即可同步更新，本机用 `agy-family host link` / `agy-family host use` / `agy-family ls` 统一管理：
  ```yaml
  services:
    family-a:
      image: ghcr.io/xy-tuoren/agy-family:latest
      restart: unless-stopped
      ports: ["127.0.0.1:8787:8787"]
      environment:
        AGY_FAMILY_ADMIN_KEY: "${ADMIN_KEY_A}"
        BOARD_TITLE: "家庭组 A"
      volumes: ["family_a_data:/data"]
    family-b:
      image: ghcr.io/xy-tuoren/agy-family:latest
      restart: unless-stopped
      ports: ["127.0.0.1:8788:8787"]
      environment:
        AGY_FAMILY_ADMIN_KEY: "${ADMIN_KEY_B}"
        BOARD_TITLE: "家庭组 B"
      volumes: ["family_b_data:/data"]
  volumes:
    family_a_data:
    family_b_data:
  ```
- **无桌面 Linux / VPS 独立主号额度采集器（个人电脑离线时仍持续更新余量）**：主号无需在个人电脑安装管理端，也不占成员席位或读取任何对话记录；在运行面板的 Linux VPS（或独立容器）上安装 Node.js 22+、`agy` 1.5.28+ 与 `agy-family` 后执行一次初始化即可：
  ```sh
  # 1. 关联已有自托管看板（不装 IDE/CLI Hook）
  npm i -g agy-family
  agy-family host link --url "https://family.example.com" --admin-key "<AGY_FAMILY_ADMIN_KEY>"

  # 2. 独立授权主号（无桌面环境可按官方 agy 登录提示复制 URL 到本地浏览器完成授权，必要时配合 SSH 端口转发）
  #    凭据仅隔离保存在本机 ~/.config/agy-family/quota-profiles/（0600 权限），绝不上传看板
  agy-family login
  agy-family master bind --email "master@gmail.com" --no-hook

  # 3. 首次测试并配置定时刷新（推荐每 20~30 分钟一次，低频省资源）
  agy-family master sync --refresh
  # crontab -e 示例（每 20 分钟刷新一次，日志写到 /tmp）：
  # */20 * * * * AGY_BIN=/usr/local/bin/agy /usr/local/bin/agy-family master sync --refresh >> /tmp/agy-master-sync.log 2>&1
  ```
  > 排查与续期：运行 `agy-family master status` 可查看最近采集时间与错误原因；若 Google 授权失效，在 VPS 上重新执行一次 `agy-family login` 即可，无需重绑看板。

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
- **切号自动免计**：成员邮箱仅做 SHA-256 哈希比对，切到非家庭组号时自动跳过上报（看板显示 `非家庭组号 · 免计`）。
- **超额拦截与按池子分模型放行**：后台开启 `auto-lock` 或手动锁定后，客户端 `PreInvocation` Hook 在发给模型前 0-Token 拦截并显示恢复倒计时（主号/管理员默认豁免，切回非家庭组号自动放行，`/family` 始终可用）；双池订阅模式下若仅单池（如 Claude）超额，显式切回仍有额度的 Gemini 模型直接放行。若有人卸载/禁用本地 Hook 硬用，3 分钟宽限期后会记录高危 `lock.bypassed` 事件并推 Webhook 告警。
- **多层防篡改**　常规同步用 `MAX()` 保留已上报的最高值。看板还提供匿名会话级里程表（抓 `session.wipe` 删记录）、14 天跨时段掉额交集排查、**单人活跃时段掉额换算率对比**（`rate.underreport` 辅助排查按比例缩水上报）、协同额度离群拦截（`quota.outlier`）、设备指纹尾号 `#xxxx` 以及逐设备版本落后提醒与最低版本门禁（`426` 拒收旧版并给出恢复指引）。
- **低写入省额度**：增量脏桶同步 + D1 批量写入将写入量压缩 98%+，满员 6 人家庭组可稳跑 Cloudflare 免费层。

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
