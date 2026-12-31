# agy-family

**A private, transparent usage dashboard built for shared Google One AI Pro / Ultra (Antigravity) family groups.**

<p>
  <a href="https://www.npmjs.com/package/agy-family"><img alt="npm version" src="https://flat.badgen.net/npm/v/agy-family?color=E85D04"></a>
  <img alt="Node 22.13+" src="https://img.shields.io/badge/node-%E2%89%A522.13-0EA5E9?style=flat-square">
  <img alt="Zero dependencies" src="https://img.shields.io/badge/dependencies-0-10B981?style=flat-square">
  <a href="./LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-6366F1?style=flat-square"></a>
  <a href="./CONTRIBUTING.md"><img alt="PRs Welcome" src="https://img.shields.io/badge/PRs-welcome-10B981?style=flat-square"></a>
  <a href="https://linux.do/"><img alt="LINUX DO" src="https://img.shields.io/badge/LINUX_DO-Community-1677FF?style=flat-square"></a>
</p>

[简体中文](./README.md) · **English**

> **The problem:**
> A Google Family Group (up to 6 members) shares one Antigravity quota pool, yet Google **only shows total remaining quota — never who used how much**. When the shared pool drains early, nobody can tell who went over their fair share.
>
> **What `agy-family` does:**
> Each member runs a zero-dependency local client that extracts **numeric usage stats** (hour buckets, models, token counts, reference USD) into your private group dashboard so everyone can see per-member usage, pool share, and fair-use caps — and can optionally **auto-interrupt over-quota requests** before they hit the model with a clear reset countdown. **The client never sends prompts, replies, code or Google credentials to the board.**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xy-tuoren/agy-family)

![agy-family Transparent Family Usage Board Preview](https://raw.githubusercontent.com/xy-tuoren/agy-family/main/assets/dashboard-preview.png)

<details>
<summary><strong>More Screenshots (Member Detail · Dark Mode · Integrity Audit · Rules &amp; Version Gate)</strong></summary>

| Member Detail Drawer (Quota &amp; 7d Trend) | Dark Mode &amp; 24h Rhythm |
| :---: | :---: |
| ![Member Detail](https://raw.githubusercontent.com/xy-tuoren/agy-family/main/assets/member-detail.png) | ![Dark Mode](https://raw.githubusercontent.com/xy-tuoren/agy-family/main/assets/dashboard-dark.png) |

| Integrity Audit &amp; Drop Correlation | Quotas, 3-Tier Pricing &amp; Min Version Gate |
| :---: | :---: |
| ![Integrity Audit](https://raw.githubusercontent.com/xy-tuoren/agy-family/main/assets/admin-audit.png) | ![Rules & Min Version Gate](https://raw.githubusercontent.com/xy-tuoren/agy-family/main/assets/admin-rules.png) |

</details>

---

## Pain Points Solved

- **Pool drained with no visibility → Dual-pool Gemini / Claude tracking**: Tracks **Antigravity 2.0 Desktop App, IDE, `agy` CLI**, plus **Orca / T3 Code / standalone ACP** against the shared 5h / weekly pools with independent Gemini and Claude progress bars (distinguishing `Full` at 100% from `Over`), supports **`0%` web-only members** who don't use Antigravity, and sends optional Webhook alerts (Feishu / DingTalk / WeCom / Telegram / Discord).
- **Alerts alone can't stop runaway spend → Automatic over-quota interception &amp; per-pool enforcement**: Configurable 3-tier policy in Admin Console (default notify-only / manual lock / **`auto-lock`**). When enabled, over-quota requests are interrupted locally via `PreInvocation` hook before reaching the model with a clear countdown notice; in dual-pool mode, exceeding one pool pauses only that pool while allowing explicit models from the healthy pool, and switching to a personal Google account always passes through.
- **Inspect what is shared** — A sync includes hourly usage, device ID, version, account verification and available quota. Prompts, replies, code, file paths and Google credentials stay off the board. Preview with `agy-family sync --dry-run` or inspect the last saved member payload with `agy-family audit`.
- **Account switching, tampering &amp; lock bypass → Auto-skip &amp; anti-tamper reconciliation**: Pauses reporting automatically when switched to a non-family Gmail; protects totals with server-side high-water locks, delete-tamper detection, multi-drop anomaly attribution, usage reports received during a lock (`lock.bypassed`), and per-device version reminders / `426` version gating.
- **No server budget needed → Zero-cost self-hosting**: Single zero-dependency package running comfortably on **Cloudflare Workers + D1 Free Tier** or self-hosted via **Docker / Node.js SQLite**.

---

## Over-Quota Auto-Interception (Client Request Blocking)

Beyond transparent tracking and Webhook alerts, `agy-family` can **automatically interrupt model requests** once a member exceeds their agreed family share, preventing one person from draining the shared weekly pool.

- **How to enable**: Open **Admin Console → Quotas &amp; Rules → Over-Quota Action** and choose one of three tiers:
  1. **Notify only (default)**: Highlights over-quota status on the board and sends optional Webhook alerts without blocking chat.
  2. **Manual lock** — In Members, click Lock, select all pools, Gemini only or Claude only, enter an optional reason and save. A single-pool pause can end at its weekly reset or when a manager releases it.
  3. **Auto-lock (`auto-lock`)**: Automatically intercepts subsequent model requests locally before they run once a member exceeds their limit.
- **Example interception notice shown to the member**:
  > 🔒 agy-family blocked this request: Your family Gemini shared quota is over the agreed limit (172.5% of personal limit, 34.5% of shared pool / 20% share). Gemini models are paused per group policy and expected to reset in 6d3h. The Claude pool still has quota available — switch explicitly to a Claude model or a personal non-family Google account to continue (`/family` for details).
- **Key safeguards**:
  - **Per-pool enforcement**: In dual-pool mode, hitting your Gemini limit only pauses Gemini while allowing explicit Claude models (and vice versa).
  - **Repeated requests** — The desktop app and IDE show one notice per minute for the same message, conversation, model pool and lock policy. Every retry still checks the lock. A new message, another conversation or a change in scope gets a fresh notice. CLI retries keep a short error so scripts can detect failure. Use `/family` to check the current status.
  - **Timed pauses** — The board saves the chosen pool’s reset time. If the time is unknown or has changed, refresh and confirm it. Releasing the pause or reaching its deadline restores the automatic policy. Independent limits still apply. Raising the share leaves manual pauses in place. Each device enforces the policy after receiving it. Choose an allowed model explicitly because automatic selection could use a paused pool.
  - **Pending usage after a weekly reset**: While devices are behind, Gemini and Claude are estimated separately. Before the family has verified five percentage points of usage this week, the server can use the previous cycle's trusted rate for the same family, plan and pool. Unexplained drops stay pending until usage is recalculated after sync. Without a current checkpoint or a usable sample, the board usually splits the full drop across reported usage. After a marked mid-cycle reset, if another member is behind and usage has a reference price, the board uses the plan and pool to estimate how much of the drop those reports can explain. The remainder stays pending. Manual balances do not trigger this estimate. Each pool keeps one internal sample with the reset time, plan, active member IDs and reference cost per percentage point. Upgrades leave it empty. Each pool checks its own timestamps so late or same-time replays of plan changes and balance increases cannot clear a newer sample.
  - **Auto-lock while devices are offline**: By default, substantial reported usage can trigger a provisional lock, which clears if later syncs bring usage under the limit. To avoid these locks, enable **Quotas & rules → Auto-lock → Wait for usage sync before auto-locking** (`autoLockRequireFullSync`, off by default). For subscriptions, provisional overages then trigger alerts and show who still needs to sync. Gemini and Claude are verified separately. Offline devices can delay a pool lock, but manual locks and individual spending caps still apply.
  - **Exemptions and usage reports during a lock** — Managers are exempt by default, personal accounts remain usable and `/family` always works. When only Claude is locked, `lock.bypassed` alerts include only Claude increases. Hourly totals cannot identify when a request started. A report may include backfill or work already in progress.

---

## Quick Start (Node.js ≥ 22.13)

**Upgrading to v0.7.33** — Run `agy-family update` and `agy-family sync --no-probe` on affected devices. Members keep their enrollment and do not need to deploy a board. After a launcher changes local proxy ports, the next Stop takes over pending uploads. Check recent network error codes such as `ECONNREFUSED` with `agy-family doctor --offline`.

Managers should back up and update the existing board once. Node.js and Docker migrate SQLite at startup. For manual Worker deployments, apply [0028](./packages/worker/migrations/0028_weekly_snapshot_segments.sql) and [0029](./packages/worker/migrations/0029_billing_statements.sql) to the existing D1 database before deploying. Monthly billing is off by default.

**Upgrading to v0.7.32** — Run `agy-family update` and `agy-family sync --no-probe` on affected devices. The updated CLI takes over queued uploads. Restart any `agy-family sync --watch` process started with v0.7.31 or earlier once, using the same options. Members keep their enrollment. Update the board to apply the version reporting and alert fixes. No new database migration is required from v0.7.31.

**Upgrading to v0.7.31** — On devices affected by stalled original IDE uploads or Homebrew Node upgrades, run `agy-family update` followed by `agy-family sync`. The updater refreshes enabled hooks. After a manual npm installation, use `agy-family hook on` to refresh commands. On macOS, a stable Homebrew path is used only when it resolves to the current Node binary.

Members keep their enrollment without deploying a board. Cloudflare Workers managers should update the existing Worker for the webhook delivery fix. There are no new database migrations since v0.7.30.

**Upgrading from v0.7.29** — Run `agy-family update` on each device showing repeated lock notices. This client fix requires no re-enrollment, board deployment or database migration.

**Upgrading from v0.7.28** — One manager upgrades each board. Back up the database first. Docker and Node.js migrate the existing volume or SQLite file on startup. On Cloudflare, update the original project with the new `agy-family deploy` or apply [0026](./packages/worker/migrations/0026_device_activity.sql) and [0027](./packages/worker/migrations/0027_member_lock_pool.sql) to the existing D1 database before deploying the Worker. Existing manual locks still cover all pools.

Members can keep their enrollment without deploying a board. Clients on v0.7.28 already understand single-pool pauses. For the new trigger and hook timestamps, policy receipts and separate offline expiration of concurrent manual and automatic limits, run `agy-family update` and then `agy-family sync` on each client host.

### 1. Family Manager: Deploy Your Board (Pick One)

#### Option 1: Cloudflare Free Tier (Recommended · Serverless)

```sh
npm i -g agy-family
agy-family deploy
```

Follow the interactive wizard to pick your local family manager email — it handles **Cloudflare D1 + Worker deployment → master quota binding → passwordless browser login** automatically.

#### Option 2: Docker / VPS Self-Hosting (Built-in SQLite)

- **One-line installer** (generates a strong admin key, binds `127.0.0.1:8787` by default):
  ```sh
  curl -fsSL https://raw.githubusercontent.com/xy-tuoren/agy-family/main/scripts/docker-deploy.sh | bash
  ```
- **Docker Compose** (ideal with a custom domain &amp; reverse proxy):
  ```sh
  git clone https://github.com/xy-tuoren/agy-family.git && cd agy-family
  cp .env.example .env
  # Set a random AGY_FAMILY_ADMIN_KEY in .env (e.g. `openssl rand -hex 32`)
  # Behind Caddy / Nginx / Cloudflare Tunnel, also set PUBLIC_BASE_URL and TRUST_PROXY=1
  docker compose up -d
  ```
- **Link to local CLI** (for inviting members and passwordless login; upgrade with `docker compose pull && docker compose up -d`):
  ```sh
  agy-family host link --url https://family.example.com --admin-key <AGY_FAMILY_ADMIN_KEY>
  ```

### 2. Family Manager: Invite Members

```sh
agy-family invite "Alice" --email "alice@gmail.com" --quota 20
```

Outputs both an **AI-chat prompt** members can paste directly into Antigravity and a terminal one-liner (pass `--quota 0` for web-only Google Family members who don't use Antigravity).

In subscription mode the Gemini and Claude (third-party) weekly pools are tracked separately; `--quota-gemini <pct>` / `--quota-claude <pct>` set a per-pool share (omitted = inherit `--quota`, `0` = no share in that pool; each pool sums to at most 100%). You can also change them later in the admin console's member editor.

To enroll a second computer for an existing member, select **Add device** or run `agy-family invite "Alice" --add-device --label "Work laptop"`. Deliver this reusable member credential privately. Each member has up to 16 additional codes. At the limit the server refuses new codes and preserves existing ones. The separate limit is 8 active devices. Rotate the invite only if all previous devices should join again.

Member cutoffs include the whole first hourly bucket. For example, on a UTC+8 board, a 23:46 cutoff includes requests at both 23:45 and 23:47. The console shows the effective start of 23:00. Purging earlier history only removes buckets before 23:00.

### 3. Family Member: Join Once, Sync Automatically

```sh
npm i -g agy-family
agy-family join "agyfam://join?d=..."
```

Usage syncs automatically after each turn, and you can use zero-token `/family` slash commands inside **Antigravity 2.0 Desktop App / IDE / `agy` CLI**:

- `/family` (`7d` / `cycle` / `30d`) — view family leaderboard &amp; personal quota progress
- `/family open` — passwordless browser dashboard login
- `/family audit` — preview the last saved member sync payload
- `/family sync` · `agy-family update` · `agy-family uninstall` — manual sync / upgrade / uninstall

#### T3 Code, Orca, Paseo and other ACP clients

Join on the **host running `agy acp` and storing the conversation databases**, including the relevant WSL or remote environment. A normal join enables automatic sync. Existing members can run `agy-family hook on` and restart their client sessions. Each Stop event queues usage for upload at the board's configured interval.

| Client | Board source | Setup |
| --- | --- | --- |
| Paseo, Zed, JetBrains and other clients running default `agy acp` | CLI | Uses the CLI store and global hooks. Each shared record counts once. |
| Orca | Orca | Scans desktop storage and `~/.orca/agy-sessions`. Recognizes `ORCA_USER_DATA_PATH` and `ORCA_USER_DATA`. Sessions that load global hooks can sync automatically. Bound accounts require opt-in below. |
| T3 Code | T3 Code | Installs the `agy-family-sync` plugin in existing isolated profiles. Keep `T3CODE_HOME` consistent for custom paths. Run `agy-family sync` after adding an instance. |
| Standalone ACP | ACP | Discovers `~/.gemini/antigravity-acp`, stores under `GEMINI_HOME`, and the data directory in `ANTIGRAVITY_HOME`. Register other profiles below. |

**Orca accounts**. A conversation can span multiple logins, and the database lacks historical per-step identities. If Orca uses only your family account, run `agy-family trust-hosted orca` to include only Orca stores with a matching verified login. Append `--group <name or index>` to select one family. Run `agy-family trust-hosted off` to restore the default and drop pending Orca retries on the next sync. Existing board history stays intact. The broader `trust-hosted on` and one-time `sync --trust-hosted` options also trust unverified Orca, T3 and ACP stores. Use these only when all those clients use the family account exclusively.

**Custom profiles**. Replace the example with the absolute path your client passes to `agy acp --gemini-dir`. The defaults are `antigravity-cli/conversations` and `antigravity-acp/conversations` inside it. For a custom `--app-data-dir`, append the same option to `acp add`. Specify the parent of `conversations` as an absolute path or a path relative to the profile.

```sh
agy-family acp add "/path/to/agent-profile"
agy-family acp list
agy-family sync --dry-run --no-probe
```

- Registrations stay local. With hooks enabled, isolated profiles get a Stop-only plugin that preserves `config/hooks.json`. It provides no pre-send blocking or `/family` commands. Add `--no-hook` to register for scanning only. Use `agy-family acp remove "/path/to/agent-profile"` to unregister while retaining sign-in and conversation files.
- Use `agy-family hook status` to see plugin counts and `agy-family doctor --offline` to check for missing plugins and skipped databases. For conflicts, read-only profiles or clients without hook support, keep `agy-family sync --watch --no-probe` running on the host. `agy-family hook off` removes unmodified managed plugins.
- Bound accounts exclude hosted stores with a known different login or API billing. The client keeps observed account-switch intervals locally to avoid charging personal usage after a switch back. Changes that start and end between scans cannot be reconstructed reliably. Use separate profiles per account.

#### Identify a device that is behind

Expand **Device activity** under a member to compare usage coverage, the last complete scan, its successful upload, the trigger and the device’s last verified quota observation. The next successful sync reports the previous pre-invocation check and policy receipt. Missing signals show as unknown. The new fields carry only timestamps and a predefined trigger.

Online status indicates recent contact. The sync interval controls upload frequency. `Stop` needs a turn to finish, and `sync --watch` needs a running process. Run `agy-family doctor --offline` on the device to inspect local activity. Only clients running `PreInvocation` can block before sending. A Stop-only plugin handles uploads.

#### An older version still appears after an upgrade

On the affected device, run `agy-family --version` and `agy-family sync --no-probe`. The updated CLI takes over pending Stop uploads when hooks are enabled. Check the queue with `agy-family doctor --offline`. Keep the local ledger and queue files.

If you started `agy-family sync --watch` with v0.7.31 or earlier, restart it once with the same arguments after upgrading. Watchers started with the updated CLI load subsequent upgrades on the next scheduled sync.

An older background process can report just after a newer foreground sync on the same device. The board records a qualifying first occurrence as informational. Repeated or manual downgrades still raise warnings, and the minimum version remains enforced.

#### Original IDE online with no new usage

Versions 0.7.27 through 0.7.30 could hold back original IDE activity. When the desktop app has no valid login, the updated client checks `~/.gemini/antigravity/conversations` against the account in `Antigravity/User/globalStorage/state.vscdb`. The separate `Antigravity IDE` profile identifies the `antigravity-ide` store independently.

Run `agy-family sync` and `agy-family doctor --offline`. New usage syncs under the verified account. Older steps lack individual account labels, so pending usage stays local by default. Keep the original conversation databases and local account ledger.

1. Preview with `agy-family sync --recover-legacy-ide --dry-run`. The terminal shows the recoverable step count. The JSON contains cumulative hourly totals.
2. **Only if the pending activity was entirely on this family account**, run `agy-family sync --recover-legacy-ide`. Continue normal sync if you used a personal account or are unsure.

For multiple families, add `--group <name-or-index>` to both commands and select one family at a time. The default lookback is 31 days. Recovery respects the member’s start time and needs the original local counters. It cannot restore deleted conversations or distinguish older exclusions already combined with personal usage.

#### Clearing local conversations

The server keeps reported usage. When a complete scan confirms removal of previously synced history, the board records an informational event without increasing risk counts or sending alerts. Live rollbacks, abnormal reductions within a session and incomplete uploads still undergo integrity checks. Turns removed before the first scan cannot be recovered.

#### Usage jumped after forking a conversation

Desktop, standalone IDE and CLI each count shared history once and keep the turns added in every branch. Step fingerprints stay on the device.

Upgrade the board first. Cloudflare deployments need `0020_native_fork_dedup.sql` and Node.js migrates on startup. Then update the member's `agy-family`, keep the original conversation files in place and run `agy-family sync --full --no-probe` on the affected device. The default window is 31 days. The board corrects verified duplicate usage and reference costs once. It preserves prior totals if the file count fell, the device has a recorded downgrade or the copies cannot explain the reduction.

#### When does the client run the official `agy`?

Incoming statusLine events can supply balances directly. When readings are missing or stale after a turn, the client may also launch `agy` to read statusLine. Login checks, manual refreshes and refresh requests from the board may invoke it too. `agy-family sync --no-probe` uses cached readings for that sync only. Subsequent hooks continue as usual.

To distinguish accounts, the client may read identity information from local login state, OAuth files or system credentials. The board receives verification results, necessary digests, usage and balances. **Google tokens stay off the board.** Inspect identities with `agy-family doctor --offline` and preview a member payload with `agy-family sync --dry-run`. The project cannot guarantee how a provider will treat an account.

#### Share a fixed monthly fee

Open **Manage family → Monthly billing**, enter a fee, currency and start day, enable **Show current monthly estimates** and save. **Everyone with board access can see estimates.** The fee and currency also apply to the filtered member breakdown. Monthly spending caps use the same start day. Choose a day from 1 to 31. Shorter months use their final day. A period starting on the 19th runs from midnight on the 19th up to, but excluding, midnight on the next 19th in the board time zone.

- Expand **Monthly estimate** for the total, member shares and estimated amounts. All sources count by the start time of each hourly usage bucket. Input, output and cache-read reference prices determine the weights, independent of quota multipliers and weekly resets. The existing member breakdown and board CSV still follow the selected dates and source.
- Unrounded weights determine whole cents or yen. The largest remainders receive leftover units first, with ties resolved by member ID. Percentages are allocated separately to 0.01%. A period without priced usage stays unallocated.
- An online device can have missing usage. The current estimate flags devices with no usage watermark or a delay beyond one sync interval. Closed periods check coverage through the actual end. Review older gaps even when recent uploads are present.
- Under **Statements**, review the period, fee, model prices, device coverage and backfills before selecting **Confirm and freeze**. Pending periods use current settings and retained usage. Deactivated members keep their reported usage. Confirm before deleting a member, since deletion removes raw usage. After changes to the start day or time zone, periods overlapping a confirmed statement are skipped.
- Confirmed statements retain member identifiers, weights, amounts, coverage summaries and the confirmation time. Managers can export a read-only CSV. Price changes and departures leave confirmed amounts intact. Changes to retained source data prompt manual review. Late uploads never carry a charge into the next period. The system does not process payments.

#### A provider reset partway through a week

The subscription board's **Cycle** filter counts Gemini and Claude from their respective weekly starts. A marked start takes precedence. Otherwise the board uses the next reset minus seven days. If no weekly start is available, the filter uses the billing month. Monthly spending caps and AI Credits keep their existing billing period.

The board detects some rebounds automatically. Managers can also mark the reset time. When a reset splits an hour, the weekly calculation subtracts the last observed counters per device, source and model at the reset. For example, if 100 steps were reported before the reset and the hourly total reaches 105, the new cycle counts 5 steps. Historical reports still show 105.

**Usage snapshots** adds up recorded rounds within the same week. The display uses 20x per Ultra round, 5x per Pro round, and percentages for unknown plans. Rebalancing uses average consumption per round. Segments already overwritten by older versions cannot be recovered automatically. Dismiss a reconciliation notice for this round. A reset or change of reason will bring it back.

The server periodically removes temporary readings and receipt time offsets older than 15 days. Splits are approximate if readings are missing from before an upgrade, the first upload spans a reset, or rapid updates were combined. Mid-hour splits use the readings introduced in [0025](./packages/worker/migrations/0025_quota_checkpoints.sql).

#### Estimate when a weekly pool will run out

Expand **Weekly outlook** for the average daily consumption of Gemini and Claude, the time to early exhaustion or projected usage at reset. Pace uses the whole pool’s consumption since the current weekly start, independent of chart dates. It requires a valid reading, six hours of observations and at least five percentage points consumed.

Capacity estimates scale attributed usage by 100 divided by attributed percentage points at the observed model mix. Reference costs, weighted costs and tokens appear separately. Estimates require at least five attributed percentage points and 80% coverage of consumption. The board explains missing uploads and mismatched readings. Member details show a daily weighted budget based on the remaining share and time, or the remaining budget when less than a day is left. Estimates have no effect on shares, enforcement or alerts.

#### Sync both quota pools when you only use the IDE

Join with an invite bound to your family email. Managers can bind during deployment or run `agy-family master bind` on a linked computer. **If your IDE provides a signed-in official `agy` executable, you can use it without installing another CLI or quota tool.** A linked manager can sync after a turn even without a separate member seat.

| Situation | What to do |
| --- | --- |
| IDE only | Use the IDE normally. At the end of a turn the client syncs usage and, when needed, reads the official [statusLine](https://antigravity.google/docs/cli/statusline/) without sending a model prompt. |
| You switch accounts or `agy` is signed out | Optionally run `agy-family login` once and select the bound family account in the official [Google sign-in flow](https://antigravity.google/docs/install/?tab=cli). Members and managers can both use it. |
| Check balances now | Run `agy-family sync --refresh-quota` (all joined groups and bound masters) or `agy-family master sync` (defaults to the active explicitly bound board; pass `--group <name>` or `--all` for others). Use `agy` 1.5.28+ so the client can verify the signed-in account before and after [`agy usage --json`](https://antigravity.google/docs/cli/commands/usage/). |
| Missing quota | Run `agy-family master status` for sign-in status, timestamps, sources and the last refresh result. For a mismatch or `#3501`, check the account and plan in the official app. |

**Keep checking the manager quota after switching accounts** by running `agy-family login` once with the manager account on the bound device. Refreshes prefer the saved sign-in matching the bound email. The IDE and regular CLI can keep using a personal account. Personal usage remains excluded under the usual attribution rules. Sign in separately for this feature even if you signed in through your IDE, `agy` or an earlier preview. Existing credentials are never copied into the new profile.

- `agy-family login --status` shows masked emails and sign-in status. If authorization expires, run `agy-family login` again. Cancelling or selecting the wrong account preserves the previous sign-in.
- `agy-family logout` deletes the local quota sign-in and leaves the IDE and regular CLI signed in. For multiple accounts, use `agy-family logout --email <address>` or `agy-family logout --all`. Local removal does not revoke access at Google.
- This feature requires an official `agy` 1.5.28+ build that supports isolated storage. It follows [T3 Code’s account isolation approach](https://github.com/pingdotgg/t3code/issues/41973). Sign-in stops if the client cannot verify isolation. The official `agy` saves and refreshes credentials under `~/.config/agy-family/quota-profiles/`. Keep this sensitive directory private and out of sync services. Encryption at rest is not guaranteed. The board never receives these credentials.

Discovery includes `~/.gemini/bin`, `~/.local/bin`, `%LOCALAPPDATA%\agy\bin` on Windows, and `PATH`. Set `AGY_BIN` to the absolute path of the official executable to override discovery. Windows uses `agy.exe` with PowerShell/ConPTY. macOS prefers the system `expect` utility, with Python 3 as the POSIX fallback. After a turn the client may probe statusLine when a reading is missing, reset or at least 15 minutes old. Regular statusLine probes have a ten-minute cooldown. Manual and board-requested refreshes are handled separately.

**Admin → Master subscription → Request refresh** queues a single request for the next regular sync on a linked manager device. It expires after 10 minutes. The board receives quota and status without Google tokens. Upgrade the server alongside the client. Cloudflare deployments require the latest D1 migrations and the self-hosted Node.js server migrates its database on startup.

Gemini and Claude each have independent five-hour and weekly timestamps. Missing readings stay unknown. Readings older than two hours and unverified readings cannot trigger automatic quota locks. If you have only the desktop app, your IDE provides no usable `agy`, or Google denies quota access, usage still syncs. Verified members can supply shared readings. Managers can also enter remaining percentages from the official UI with a command such as `agy-family master set --tier Pro --gemini-weekly 68 --3p-weekly 42`.

### 4. Let AI Deploy &amp; Manage for You (Agent Skill)

Install into Antigravity / Claude Code / Codex / Cursor ([`skills/agy-family/SKILL.md`](./skills/agy-family/SKILL.md)):

```sh
npx skills add xy-tuoren/agy-family
```

Then simply ask your AI to deploy `agy-family` or invite a new member.

---

## FAQ

### 1. Without a reverse proxy, does this rely purely on the honor system? What if someone uses an unenrolled device?

Members connect directly to Google using the official clients. The board does not proxy model requests. A device without the local client cannot be blocked before sending a request.

In practice, enforcement relies on two layers:

- **Enrolled devices** — With `auto-lock` enabled and the hook running, `PreInvocation` can block a request locally. Further reported activity during a lock can trigger `lock.bypassed`. Local staging and server high-water marks protect recorded usage. They cannot restore turns deleted before the first scan.
- **Unenrolled devices** — Large discrepancies between reported usage and observed balances can trigger `quota.unattributed`. Delays, offline devices and account changes can also cause gaps. An alert does not identify an offender. Until coverage catches up, estimated shares can run high. Enable `autoLockRequireFullSync` to defer automatic subscription locks during incomplete coverage.

### 2. How does attribution work with multiple Google accounts (or multiple family groups) on one device?

Common multi-account workflows are isolated automatically, with one explicit boundary:

- **Switching between family and personal accounts (even mid-hour)**: With SHA-256 email binding, a local incremental attribution ledger (`account-ledger.json`) tracks raw watermarks per turn. Tokens spent while switched to a personal account are recorded as excluded deltas, so mid-hour switches neither bill personal usage to the family board nor lose subsequent family turns.
- **Desktop, IDE and CLI** — When multiple accounts or clients are in use, the local ledger holds back usage it cannot attribute. A manual sync or preview reports this. A later sign-in counts only new usage, so some older turns may go uncounted. A delayed CLI statusLine can confirm unchanged counters for steps within the last five minutes. Check each client's account status with `agy-family doctor --offline`.
- **Joining multiple family groups on one computer**: `agy-family join` supports coexisting memberships bound to distinct emails with isolated per-group ledgers, and `agy-family login` stores isolated quota profiles (`quota-profiles/`) so shared quota refreshes keep working while your daily IDE/CLI is signed into a personal account.
- **Known limitation**: Official local SQLite `steps` tables do not store an email column on each individual step, so attribution relies on real-time turn hooks (`Stop` / `statusLine`). If a client does not trigger a sync while you change accounts, historical steps cannot be reliably split by account.

---

## More Options &amp; Details

<details>
<summary><strong>More Deployment Methods (Cloudflare Button · <code>docker run</code> · Bare-Metal Node.js · Curl Script)</strong></summary>

- **1-Click Cloudflare Browser Deploy** (zero CLI): click below, set `AGY_FAMILY_ADMIN_KEY`, and optionally link via `agy-family host link`.

  [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xy-tuoren/agy-family)

- **Direct `docker run`** (set `TRUST_PROXY=1` or `cloudflare` behind a reverse proxy; set `BIND_HOST=0.0.0.0` only when exposing port `8787` directly):
  ```sh
  export AGY_FAMILY_ADMIN_KEY="$(openssl rand -hex 32)"
  docker run -d --name agy-family --restart unless-stopped \
    --cap-drop ALL --security-opt no-new-privileges \
    -p 127.0.0.1:8787:8787 \
    -e AGY_FAMILY_ADMIN_KEY \
    -e BOARD_TITLE="Antigravity Family Board" \
    -e PUBLIC_BASE_URL="https://family.example.com" \
    -e TRUST_PROXY=1 \
    -v agy_family_data:/data \
    ghcr.io/xy-tuoren/agy-family:latest
  ```
- **Bare-metal Node.js 22** (no Docker, built-in `node:sqlite`):
  ```sh
  npm i -g agy-family
  agy-family serve --port 8787
  ```
- **macOS / Linux curl installer** (no npm; supports `AGY_FAMILY_VERSION` and `AGY_FAMILY_SHA256`):
  ```sh
  curl -fsSL https://raw.githubusercontent.com/xy-tuoren/agy-family/main/scripts/install.sh | bash -s -- "agyfam://join?d=..."
  ```
- **Two independent boards on one VPS** — Run one instance per family. Each has its own database, admin key, viewer password and public URL. Use the [Compose file](./examples/compose.families.yml) and [sample environment](./examples/.env.example) from the repository root. Generate four independent secrets and set both public HTTPS URLs before starting.
  ```sh
  cp -n examples/.env.example examples/.env
  chmod 600 examples/.env
  # Edit examples/.env. Generate each secret separately with openssl rand -hex 32.
  docker compose -p agy-families --env-file examples/.env -f examples/compose.families.yml config -q
  docker compose -p agy-families --env-file examples/.env -f examples/compose.families.yml up -d
  ```
  Route separate hostnames to `127.0.0.1:8787` and `127.0.0.1:8788`. Ports on one hostname [share cookies](https://www.rfc-editor.org/rfc/rfc6265.html#section-8.5) and sessions use path `/`. Use distinct subdomains. For existing deployments, preserve the original Compose project and volume names to keep using the same data. To upgrade, run the same Compose command with `pull` followed by `up -d`.
- **Headless Linux / VPS collector** — Use a dedicated OS user with a persistent home directory. Install Node.js ≥ 22.13, official `agy` ≥ 1.5.28 and `agy-family`. Bind each address before signing in so the allowed accounts include the second family. Follow the official sign-in flow, forwarding the callback port over SSH if needed.
  ```sh
  agy-family host link --name family-a --url "https://a.example.com" --admin-key "$ADMIN_KEY_A"
  agy-family master bind --group family-a --email "master-a@example.com" --no-hook --no-probe
  agy-family login
  agy-family master sync --group family-a --refresh
  agy-family master status --group family-a --no-probe
  ```
  Supply the admin key in the interactive shell. Keep it out of cron. Once the first check succeeds, use the same user's crontab. Check `command -v node agy agy-family` and adjust PATH. An explicit group keeps the scheduled target stable across `host use` changes.
  ```cron
  PATH=/usr/local/bin:/usr/bin:/bin
  */20 * * * * umask 077 && agy-family master sync --group family-a --refresh >> "$HOME/.config/agy-family/collector-a.log" 2>&1
  ```
  Repeat for the second family with its own group, URL, key, address and log file. No `join` or member seat is needed. Master sync does not scan conversations. Keep the collector's `~/.config/agy-family/` private and separate from the board containers. Run `agy-family login` again if authorization expires. Upgrade with `agy-family update --no-hook`.

</details>

<details>
<summary><strong>Multi-Group &amp; Advanced CLI Commands</strong></summary>

```sh
agy-family deploy --self --member "Owner" --email "master@gmail.com" # Non-interactive deploy
agy-family ls                           # List all hosted & joined family groups
agy-family host show [--reveal-key]     # Show active hosted group info
agy-family host use <group-name|index>  # Switch active hosted group (keeps per-board master bindings intact)
agy-family open <group-name|index>      # Passwordless browser login
agy-family open --link                  # Print 5-minute single-use mobile link
agy-family master bind [--group <name>] # Bind master quota account per hosted board (--force to move across boards)
agy-family master sync [--group <name>|--all] # Sync master quota (defaults to active explicitly bound board)
agy-family master unlink [--group <name>|--legacy|--all] # Remove one board's master binding (keeps shared quota auth)
agy-family update --server              # Upgrade both local CLI & cloud board
```

> **Multiple masters & independent boards**: A single admin can manage separate family boards on one machine. `master.json` stores bindings per normalized board URL without merging data across families, and its top-level compatibility mirror always tracks the active hosted board only (omitted when the active board is unbound). Legacy single-board v1 bindings upgrade automatically (matching only the sole host's URL, and removable via `master unlink --group`); unconfirmed v2 `no-host` entries require explicit confirmation once a host is linked and will not auto-send, and if multiple hosted boards exist, an unscoped legacy binding is frozen as ambiguous and will never auto-retarget even after unlinking down to one board (run `agy-family master bind --group <name>` or `agy-family master unlink --legacy`). When multiple hosts exist, `master unlink` without a selector refuses if multiple bindings exist or if the sole binding belongs to a non-active board; passing conflicting `--group`/`--host` and `--url` is rejected before any side effect. Replacing a board's master (including a single-host implicit v1 binding) or moving across boards with `--force` captures host and binding snapshots before requesting `overview` and re-checks them after probing (before upload) and before commit; it requires target acceptance evidence (a confirmed matching board manager from `overview`, or a successful quota upload); when `overview` confirms a matching manager, replacement succeeds even without local quota, while if neither a matching manager confirmation nor a verified quota upload is available—or on explicit account mismatch or HTTP 409—existing bindings, local authorizations, and `pending` refresh state remain unchanged (an HTTP request already emitted on the wire cannot be recalled). `host unlink` (supports `--group`) removes only that board's master binding and throttle directory while preserving `quota-profiles/` still referenced elsewhere; successfully replacing an existing master binding also prunes displaced unreferenced authorizations and cache slots.

</details>

<details>
<summary><strong>How Privacy &amp; Anti-Tamper Work</strong></summary>

- **Local processing** reads numeric usage from `conversations/*.db`, including live `.db-wal` frames and compacted turns. The installed official `agy` handles sign-in and live quota checks. Google credentials never go to the board.
- **Account changes** — With an email binding, the client compares SHA-256 hashes and excludes usage identified as personal. Other clients signed in to the family account can continue reporting.
- **Zero-Token Over-Quota Interception &amp; Per-Pool Lock**: When `auto-lock` or manual lock is active, the local `PreInvocation` hook blocks requests before the model runs (0 tokens) with a clear recovery countdown (manager exempt by default; personal non-family accounts and `/family` always pass through). In dual-pool subscription mode, exceeding only one pool (e.g. Claude) blocks that pool while allowing explicit models from the healthy pool (e.g. Gemini). Only increases in locked pools count toward the alert.
- **Tamper detection** uses server-side `MAX()` to preserve high-water marks in ordinary syncs. Additional checks include an anonymous per-conversation session odometer (`session.wipe`), 14-day multi-drop time-slice correlation, **solo-window drop-rate peer calibration** (`rate.underreport` to surface proportional under-reporting), collaborative quota outlier rejection (`quota.outlier`), anonymized device fingerprint `#xxxx`, and per-device update reminders with an admin-configurable minimum client version gate (`426 Upgrade Required`).
- **Fewer repeated writes** — Regular syncs send only changed hourly totals and D1 batches writes. Actual usage depends on the number of active devices and models, and how often they sync.

</details>

<details>
<summary><strong>Repository Layout &amp; Local Development</strong></summary>

```text
packages/
├── core/          # Zero-dep read-only SQLite + protobuf parser, pricing, buckets, quota
├── server-core/   # Shared server (API + light/dark UI + Admin Console + Webhooks)
├── worker/        # Cloudflare Workers + D1 adapter
├── server-node/   # Node.js >=22.13 built-in SQLite server
└── cli/           # Unified zero-dep CLI
skills/
└── agy-family/    # Standard Agent Skill (SKILL.md + REFERENCE.md)
```

```sh
npm test                 # Run unit, integration, and Cloudflare D1 adapter tests
HOST=127.0.0.1 npm run serve
```

</details>

---

## Contributing (PRs Welcome)

Bug fixes, UI/mobile improvements, client compatibility patches, and documentation updates are all very welcome — feel free to [open a Pull Request](https://github.com/xy-tuoren/agy-family/pulls) or [start an Issue](https://github.com/xy-tuoren/agy-family/issues)!

- **Small fixes & UX improvements**: Fork and open a focused PR directly (one topic per PR; tested AI-assisted PRs are welcome too).
- **Larger features or schema/protocol changes**: Open an issue first to align on scope and keep things lightweight.
- **Run `npm test` before submitting** — no need to bump version numbers or `CHANGELOG.md`. Original commits and contributor attribution are preserved on merge.
- See [CONTRIBUTING.md](./CONTRIBUTING.md) for local setup and project guardrails (zero dependencies, privacy boundaries, Cloudflare free-tier friendliness).

## Feedback, Acknowledgments &amp; License

- Found a bug or have an idea? Please [open an issue](https://github.com/xy-tuoren/agy-family/issues). If `agy-family` helps your family group, a ⭐ star is appreciated!
- Thanks to the [LINUX DO](https://linux.do/) community and all contributors for feedback, PRs, and support.
- Released under the [MIT](./LICENSE) license — 100% open source.

## Star History

<a href="https://www.star-history.com/#xy-tuoren/agy-family&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=xy-tuoren/agy-family&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=xy-tuoren/agy-family&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=xy-tuoren/agy-family&type=Date" />
 </picture>
</a>
