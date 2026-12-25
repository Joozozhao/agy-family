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
> Each member runs a zero-dependency local client that reads **numeric usage stats only** (hour buckets, models, token counts, reference USD) into your private group dashboard so everyone can see per-member usage, pool share, and fair-use caps — and can optionally **auto-interrupt over-quota requests** before they hit the model with a clear reset countdown. **Prompts, replies, code, and Google credentials never leave your device.**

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
- **Privacy worries → Numeric stats only, auditable anytime**: Extracts only hour buckets, models, tokens, and reference USD strictly read-only. **Prompts, replies, code, file paths, and Google credentials never leave your device.** Verify exact payloads anytime with `agy-family audit`.
- **Account switching, tampering &amp; lock bypass → Auto-skip &amp; anti-tamper reconciliation**: Pauses reporting automatically when switched to a non-family Gmail; protects totals with server-side high-water locks, delete-tamper detection, multi-drop anomaly attribution, hook-bypass alerts (`lock.bypassed`), and per-device version reminders / `426` version gating.
- **No server budget needed → Zero-cost self-hosting**: Single zero-dependency package running comfortably on **Cloudflare Workers + D1 Free Tier** or self-hosted via **Docker / Node.js SQLite**.

---

## Over-Quota Auto-Interception (Client Request Blocking)

Beyond transparent tracking and Webhook alerts, `agy-family` can **automatically interrupt model requests** once a member exceeds their agreed family share, preventing one person from draining the shared weekly pool.

- **How to enable**: Open **Admin Console → Quotas &amp; Rules → Over-Quota Action** and choose one of three tiers:
  1. **Notify only (default)**: Highlights over-quota status on the board and sends optional Webhook alerts without blocking chat.
  2. **Manual lock**: Admins can lock or unlock individual members anytime from the Members tab.
  3. **Auto-lock (`auto-lock`)**: Automatically intercepts subsequent model requests locally before they run once a member exceeds their limit.
- **Example interception notice shown to the member**:
  > 🔒 agy-family blocked this request: Your family Gemini shared quota is over the agreed limit (172.5% of personal limit, 34.5% of shared pool / 20% share). Gemini models are paused per group policy and expected to reset in 6d3h. The Claude pool still has quota available — switch explicitly to a Claude model or a personal non-family Google account to continue (`/family` for details).
- **Key safeguards**:
  - **Per-pool enforcement**: In dual-pool mode, hitting your Gemini limit only pauses Gemini while allowing explicit Claude models (and vice versa).
  - **Instant unlock &amp; automatic reset**: Automatically clears when the weekly pool resets; raising a member's quota or clicking Unlock in Admin Console takes effect on their very next request.
  - **Pending usage after a weekly reset**: While devices are behind, Gemini and Claude are estimated separately. Before the family has verified five percentage points of usage this week, the server can use the previous cycle's trusted rate for the same family, plan and pool. Unexplained drops stay pending until usage is recalculated after sync. With neither a current checkpoint nor a usable sample, the full drop is still shared by reported usage and estimates may be high. Each pool keeps one internal sample with the reset time, plan, active member IDs and reference cost per percentage point. Upgrades leave it empty. Each pool checks its own timestamps so late or same-time replays of plan changes and balance increases cannot clear a newer sample.
  - **Auto-lock while devices are offline**: By default, substantial reported usage can trigger a provisional lock, which clears if later syncs bring usage under the limit. To avoid these locks, enable **Quotas & rules → Auto-lock → Wait for usage sync before auto-locking** (`autoLockRequireFullSync`, off by default). For subscriptions, provisional overages then trigger alerts and show who still needs to sync. Gemini and Claude are verified separately. Offline devices can delay a pool lock, but manual locks and individual spending caps still apply.
  - **Safe exemptions &amp; bypass detection**: Family managers are exempt by default, personal non-family Google accounts pass through automatically, and `/family` always works. Removing or disabling local hooks to keep consuming triggers a high-severity `lock.bypassed` audit event and Webhook alert after a 3-minute grace period.

---

## Quick Start (Node.js ≥ 22.13)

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

### 3. Family Member: Join Once, Sync Automatically

```sh
npm i -g agy-family
agy-family join "agyfam://join?d=..."
```

Usage syncs automatically after each turn, and you can use zero-token `/family` slash commands inside **Antigravity 2.0 Desktop App / IDE / `agy` CLI**:

- `/family` (`7d` / `cycle` / `30d`) — view family leaderboard &amp; personal quota progress
- `/family open` — passwordless browser dashboard login
- `/family audit` — inspect exact last uploaded JSON payload
- `/family sync` · `agy-family update` · `agy-family uninstall` — manual sync / upgrade / uninstall

> **Members bound to a Google account (Orca)**: Because Orca conversation databases do not record per-step account ownership and do not trigger CLI Stop hooks, bound-account mode **skips Orca usage by default** (even when a local OAuth token file matches your family email) so personal-account usage cannot mix in after mid-session switches. If you use Orca on a device **exclusively with your family account**, you can explicitly opt in via `agy-family trust-hosted on` (or one-shot `agy-family sync --trust-hosted`). Turning it off (`agy-family trust-hosted off`) clears queued Orca retries and replay baselines on the next sync while keeping already-stored history intact (`v0.7.12+` servers automatically perform a one-time odometer re-baseline on upgrade so default exclusion does not trigger false DB-deletion alerts). Other sources and unbound members are unaffected.

#### Usage jumped after forking a conversation

Desktop, standalone IDE and CLI each count shared history once and keep the turns added in every branch. Step fingerprints stay on the device.

Upgrade the board first. Cloudflare deployments need `0020_native_fork_dedup.sql` and Node.js migrates on startup. Then update the member's `agy-family`, keep the original conversation files in place and run `agy-family sync --full --no-probe` on the affected device. The default window is 31 days. The board corrects verified duplicate usage and reference costs once. It preserves prior totals if the file count fell, the device has a recorded downgrade or the copies cannot explain the reduction.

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

Discovery includes `~/.gemini/bin`, `~/.local/bin`, `%LOCALAPPDATA%\agy\bin` on Windows, and `PATH`. Set `AGY_BIN` to the absolute path of the official executable to override discovery. Windows uses `agy.exe` with PowerShell/ConPTY. macOS prefers the system `expect` utility, with Python 3 as the POSIX fallback. Automatic collection runs after a turn when a reading is missing, reset or at least 15 minutes old, with 10 minutes between attempts. `sync --watch` never polls Google for quota. Use `--no-probe` to send existing readings only.

**Admin → Master subscription → Request refresh** queues a single request for the next regular sync on the linked manager device. It expires after 10 minutes. The board receives quota and status without Google tokens. Upgrade the server alongside the client. Cloudflare deployments apply `0019_quota_windows.sql` and the self-hosted Node.js server migrates its database on startup.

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

Antigravity members connect directly from Google's official clients to Google's servers. To avoid Google ToS bans and ensure the group manager never sees members' prompts or source code, `agy-family` deliberately does not route traffic through a man-in-the-middle proxy. As a physical consequence, a machine where `agy-family` was never installed cannot be blocked *before* sending a request.

In practice, enforcement relies on two layers:

- **Enrolled devices enforce limits locally**: With `auto-lock` enabled, over-quota members are blocked before model invocation by the local `PreInvocation` hook (0 tokens). Removing or disabling the hook triggers a `lock.bypassed` alert, and deleting local chats (including within throttle windows) is countered by step-digest staging, session watermarks, and server-side `MAX()`.
- **Unenrolled usage is caught by official pool reconciliation**: The board reconciles reported usage against Google's actual 5h / weekly remaining pool percentages. If someone consumes shared quota from an unenrolled machine, the unexplained pool drop raises a `quota.unattributed` alert, **isolates the unattributed drop so honest reporting teammates are never over-charged or falsely locked**, and narrows down offline / account-mismatch / zero-reporting suspects. In a family group of at most 6 people, persistent ghost usage is straightforward for the manager to spot and remove from Google Family.

### 2. How does attribution work with multiple Google accounts (or multiple family groups) on one device?

Common multi-account workflows are isolated automatically, with one explicit boundary:

- **Switching between family and personal accounts (even mid-hour)**: With SHA-256 email binding, a local incremental attribution ledger (`account-ledger.json`) tracks raw watermarks per turn. Tokens spent while switched to a personal account are recorded as excluded deltas, so mid-hour switches neither bill personal usage to the family board nor lose subsequent family turns.
- **Different accounts across Desktop App, 2.x IDE, and `agy` CLI**: Active accounts are detected independently per surface (`desktopApp`, `ide`, `cli`), so using a personal account in Desktop App while running a family account in CLI or IDE stays separated.
- **Joining multiple family groups on one computer**: `agy-family join` supports coexisting memberships bound to distinct emails with isolated per-group ledgers, and `agy-family login` stores isolated quota profiles (`quota-profiles/`) so shared quota refreshes keep working while your daily IDE/CLI is signed into a personal account.
- **Known limitation**: Official local SQLite `steps` tables do not store an email column on each individual step, so attribution relies on real-time turn hooks (`Stop` / `statusLine`). If hooks are disabled while repeatedly switching accounts offline—or in third-party frontends that record no per-step identity and fire no hooks (such as Orca, excluded by default under bound mode)—historical steps cannot be retroactively split by account.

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
- **Hosting multiple independent family boards on one VPS (recommended over single-instance multi-tenancy)**: To keep each family's SQLite database, `AGY_FAMILY_ADMIN_KEY`, and session cookies physically isolated with zero cross-tenant leakage risk, run separate services from the same Docker image in one `docker-compose.yml` (one `docker compose pull && docker compose up -d` upgrades all boards together) and manage them from one CLI via `agy-family host link` / `agy-family host use` / `agy-family ls`:
  ```yaml
  services:
    family-a:
      image: ghcr.io/xy-tuoren/agy-family:latest
      restart: unless-stopped
      ports: ["127.0.0.1:8787:8787"]
      environment:
        AGY_FAMILY_ADMIN_KEY: "${ADMIN_KEY_A}"
        BOARD_TITLE: "Family A"
      volumes: ["family_a_data:/data"]
    family-b:
      image: ghcr.io/xy-tuoren/agy-family:latest
      restart: unless-stopped
      ports: ["127.0.0.1:8788:8787"]
      environment:
        AGY_FAMILY_ADMIN_KEY: "${ADMIN_KEY_B}"
        BOARD_TITLE: "Family B"
      volumes: ["family_b_data:/data"]
  volumes:
    family_a_data:
    family_b_data:
  ```
- **Headless Linux / VPS standalone master quota collector (keeps balances updated while personal computers are offline)**: Does not require joining as a member, uses zero device/member seats, installs no IDE hooks, and reads no personal conversations. On a Linux VPS with Node.js 22+, official `agy` 1.5.28+, and `agy-family`:
  ```sh
  # 1. Link your existing self-hosted board (no hooks needed)
  npm i -g agy-family
  agy-family host link --url "https://family.example.com" --admin-key "<AGY_FAMILY_ADMIN_KEY>"

  # 2. Sign in the master account into an isolated local profile (on headless servers, open the official OAuth URL
  #    in a local browser with SSH port-forwarding if required). Credentials stay in ~/.config/agy-family/quota-profiles/ (0600)
  #    and are never sent to the board.
  agy-family login
  agy-family master bind --email "master@gmail.com" --no-hook

  # 3. Verify once, then schedule periodic refreshes (every 20–30 minutes is plenty)
  agy-family master sync --refresh
  # Example crontab entry (every 20 minutes):
  # */20 * * * * AGY_BIN=/usr/local/bin/agy /usr/local/bin/agy-family master sync --refresh >> /tmp/agy-master-sync.log 2>&1
  ```
  > Troubleshooting & re-auth: run `agy-family master status` to inspect timestamps and error reasons; if Google sign-in expires, re-run `agy-family login` on the VPS without re-binding the board.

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
- **Auto-Skip Non-Family Accounts**: Compares member emails via SHA-256 hash only; skips reporting automatically when switched to another account.
- **Zero-Token Over-Quota Interception &amp; Per-Pool Lock**: When `auto-lock` or manual lock is active, the local `PreInvocation` hook blocks requests before the model runs (0 tokens) with a clear recovery countdown (manager exempt by default; personal non-family accounts and `/family` always pass through). In dual-pool subscription mode, exceeding only one pool (e.g. Claude) blocks that pool while allowing explicit models from the healthy pool (e.g. Gemini). Disabling the local hook to keep consuming raises a high-severity `lock.bypassed` audit event &amp; Webhook alert after a 3-minute grace window.
- **Tamper detection** uses server-side `MAX()` to preserve high-water marks in ordinary syncs. Additional checks include an anonymous per-conversation session odometer (`session.wipe`), 14-day multi-drop time-slice correlation, **solo-window drop-rate peer calibration** (`rate.underreport` to surface proportional under-reporting), collaborative quota outlier rejection (`quota.outlier`), anonymized device fingerprint `#xxxx`, and per-device update reminders with an admin-configurable minimum client version gate (`426 Upgrade Required`).
- **Free-Tier Friendly**: Delta-bucket sync + batched D1 writes cut D1 writes by 98%+, keeping a full 6-member group well inside Cloudflare's free tier.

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
