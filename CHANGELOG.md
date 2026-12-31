# Changelog

All notable changes to **agy-family** are documented in this file.

## [0.7.33] - 2026-12-31

- [#77](https://github.com/xy-tuoren/agy-family/issues/77) Replace stale background upload workers when the launcher's proxy changes, retaining queued usage and exposing nested network error codes without recording proxy URLs.
- [#75](https://github.com/xy-tuoren/agy-family/issues/75) Add opt-in fixed monthly estimates across all sources and admin-only historical statements. Allocate by unrounded model reference prices and whole currency units. Review coverage, confirm once, export the frozen CSV and flag late data for manual review.
- [#78](https://github.com/xy-tuoren/agy-family/pull/78) Preserve observed segments across mid-week refills, normalize quota suggestions per round, display plan multiples and support monthly start days through 31. Monthly billing uses hourly usage timestamps, independent of weekly boundaries.
- [#76](https://github.com/xy-tuoren/agy-family/pull/76) Dismiss the current quota reconciliation notice with a top-right button. New cycles and changed reasons can surface again.

Thanks to @Joozozhao for the weekly snapshot, calendar and notice contributions. These changes were integrated selectively. Back up the existing board and upgrade it once. Node.js and Docker migrate SQLite on startup. Apply D1 migrations `0028_weekly_snapshot_segments.sql` and `0029_billing_statements.sql` before manually deploying the Worker. Members keep their enrollment and can run `agy-family update` followed by `agy-family sync --no-probe`.

## [0.7.32] - 2026-12-29

- [#74](https://github.com/xy-tuoren/agy-family/issues/74) Transfer pending Stop uploads to the updated CLI without losing queued usage. A running `sync --watch` started with this version picks up future upgrades on the next scheduled sync.
- Keep each device's confirmed version and successful sync time consistent when an older request arrives late or finishes last. A qualifying first background overlap is informational. Repeated or manual downgrades still raise warnings, and the minimum version remains enforced.

Run `agy-family update` and `agy-family sync --no-probe` on affected devices. Restart any watcher started with v0.7.31 or earlier once, using the same options. Update the board for the server changes. No new database migration is required from v0.7.31.

## [0.7.31] - 2026-12-28

- [#73](https://github.com/xy-tuoren/agy-family/issues/73) Restore uploads from the original Antigravity IDE when the desktop app has no valid login. Keep standalone IDE credentials separate. Preview eligible pending steps with `agy-family sync --recover-legacy-ide --dry-run`. Remove `--dry-run` only when all pending usage belongs to the bound family account.
- [#72](https://github.com/xy-tuoren/agy-family/pull/72) Fix webhook delivery under the existing Cloudflare Workers compatibility date. Reject redirects without following them. Thanks to @jalo1991 for the contribution.
- [#71](https://github.com/xy-tuoren/agy-family/issues/71) Prefer stable Homebrew links to the same Node binary when installing or refreshing macOS hooks and the status line.

Run `agy-family update` and `agy-family sync` on affected clients. Update the existing Worker for the webhook fix. No new database migration is needed from v0.7.30.

## [0.7.30] - 2026-12-28

- [#71](https://github.com/xy-tuoren/agy-family/issues/71) Show one lock notice per minute when the desktop app or IDE redelivers the same message under the same policy. Each retry still checks the lock. CLI retries keep a brief error for scripts.
- New messages, other conversations, scope changes and a new lock after an observed unlock get a fresh notice. The local cache stores a digest and timestamp. If the cache is unavailable, the hook still blocks the request and shows the full notice.

Run `agy-family update` on each affected device. Boards on v0.7.29 need no deployment or database migration for this fix.

## [0.7.29] - 2026-12-28

- [#70](https://github.com/xy-tuoren/agy-family/issues/70) Keep verified cleanup of previously synced conversations informational, including exact retries of the same historical reduction. Retain server totals and keep integrity checks for live or unconfirmed changes.
- [#68](https://github.com/xy-tuoren/agy-family/issues/68) Show per-device scan, successful upload, sync trigger, verified quota observation, pre-invocation check and policy receipt. Missing signals stay unknown. Use `agy-family doctor --offline` for local checks.
- [#67](https://github.com/xy-tuoren/agy-family/issues/67) Pause all models or just Gemini or Claude for a member. Single-pool pauses can end at the selected weekly reset. Returning to automatic policy preserves independent limits.
- [#63](https://github.com/xy-tuoren/agy-family/issues/63) Estimate each weekly pool’s pace, projected exhaustion, equivalent reference cost, weighted cost and tokens. Member budgets and estimates are for planning only.

Managers should back up and upgrade the existing board once. Node.js and Docker migrate SQLite on startup. Apply D1 migrations `0026_device_activity.sql` and `0027_member_lock_pool.sql` before deploying the Worker. Existing manual locks keep their full scope. Members keep their enrollment. Update member clients for the new diagnostic signals and independent offline expiry of overlapping restrictions. Stop-only integrations support uploads only.

## [0.7.28] - 2026-12-27

- T3 Code and registered Antigravity ACP profiles can queue usage uploads after each turn using a local Stop plugin. Existing profile hooks stay intact. Use `agy-family acp add <gemini-dir>` for isolated clients and `agy-family doctor --offline` to check registration and skipped stores. Default `agy acp` clients such as Paseo share the CLI store.
- Discover Orca desktop and remote/WSL stores, including `~/.orca/agy-sessions`. For devices using Orca exclusively with a family account, `agy-family trust-hosted orca` opts bound members into matching verified Orca logins without trusting other unverified stores. Bound members still skip Orca by default.
- Preserve native login state across hosted hooks, exclude observed personal or API billing intervals on later scans, and prevent duplicate reporting across storage aliases. Narrowing trust rebuilds unverified hosted retries from eligible local files. Sync pending usage before upgrading and keep the original databases.
- After a marked mid-cycle reset, the board holds unexplained weekly consumption pending when another member is behind and priced usage can be estimated. Backfill recalculates the split separately for Gemini and Claude.

Upgrade the board and member clients. No additional migration is needed from 0.7.27. Restart active ACP sessions after installing hooks. The Stop plugin does not intercept prompts. Account changes entirely between scans cannot be reconstructed.

## [0.7.18] - 2026-12-17

- Fixed [#39](https://github.com/xy-tuoren/agy-family/issues/39) via PR [#40](https://github.com/xy-tuoren/agy-family/pull/40) (plus Round-2 hardening): isolated `master.json` v2 bindings per normalized board URL so one admin can manage multiple independent family boards with distinct master accounts without silent overwrites, cross-board quota misrouting, or dual-device pending-refresh claim races.
- Added strict URL validation across `host link` / `master` commands, safe explicit target selection (`host unlink --group`, `master sync --group|--all`, `master unlink --group|--legacy|--all`, duplicate `boardTitle` ambiguity checks, and numeric index disambiguation), per-host `statusline` / `Stop` sequential batching & independent throttles, and unified lock-ordered commits (`client-config` → `quota-profiles` → `quota-cache`) with fail-closed `SQLITE_BUSY` handling and Windows `renameFileAtomic` retries.
- Kept full backwards compatibility for existing single-board v1 `master.json` setups (auto-pinning on first sync, top-level mirror tracking the active host only, freezing ambiguous multi-host legacy entries safely) and cleaned up unreferenced `quota-profiles/` + `quota-cache.json` slots on replacement, unlink, and same-board `join --force`.

## [0.7.17] - 2026-12-17

- Fixed [#35](https://github.com/xy-tuoren/agy-family/issues/35) via PR [#36](https://github.com/xy-tuoren/agy-family/pull/36) (plus boundary hardening): each weekly pool (`gemini-weekly` / `3p-weekly`) now retains one internal trusted prior-cycle reference rate (`quota_pool_changes.baseline_json`, D1 migration `0021_weekly_pool_baseline.sql`) so new-cycle drops before first full-family coverage are isolated into `pendingCoveragePct` rather than inflating synced members' provisional share (~2× on Ultra).
- Hardened weekly baseline watermarks and invalidation: resetless `100%` idle readings no longer carry prior-week rolling spend into `covered_usd` (and pre-existing rows self-heal on first drop), `pricingCache` rate changes and `#34` retroactive fork re-baselines invalidate stale baselines, concurrent earlier coverage checkpoints no longer block newer rebound/tier-switch invalidations, synthetic new-cycle starts suppress `acute` lag snapshots consistently, and adjacent-cycle matching tolerates upstream reset jitter and DST spring-forward (`-75m`).
- Improved Windows ConPTY background quota probe reliability by expanding the `win32` `hardKill` headroom (`+10s`) for PowerShell + C# `Add-Type` compilation under heavy CPU/Defender contention.

## [0.7.16] - 2026-12-16

- Improved the Upgrade modal Deploy Hook shortcut ("去配置 Hook →" / "Edit"): deterministically opens the Rules tab, expands Advanced Settings, scrolls to the Deploy Hook URL field, focuses and selects the input (including immediately after unlocking Admin), and adds a direct Edit shortcut when a Deploy Hook is already configured.

## [0.7.15] - 2026-12-16

- Fixed [#34](https://github.com/xy-tuoren/agy-family/issues/34). Desktop, standalone IDE and CLI now count inherited steps once per surface and keep new turns in each branch. Local metadata fingerprints stay on the device.
- Added a one-time correction for inflated native hours, reference costs and device totals. Upgrade the board first, including D1 migration `0020_native_fork_dedup.sql`, then upgrade members and sync with the original conversation files in place. Normal high-water checks still apply to unverified reductions and subsequent syncs.

## [0.7.14] - 2026-12-15

- Fixed `agy-family master status` exiting with `quotaRefreshHint is not defined` when the official `agy` is missing or signed out. The command now explains the next step and still shows the bound account, hook status and cached quota. This fixes a diagnostic failure in 0.7.13 affecting [#33](https://github.com/xy-tuoren/agy-family/issues/33).

## [0.7.13] - 2026-12-15

- Fixed the Windows account mix-up reported in [#33](https://github.com/xy-tuoren/agy-family/issues/33). Direct CLI account observations take precedence over stale login records. Usage attribution and quota ownership are checked independently.
- Added IDE-managed `agy` discovery, optional `agy-family login` for both members and managers, after-turn statusLine capture and identity-checked on-demand quota refresh. Ordinary sync no longer initiates an OAuth exchange against Cloud Code.
- Added separate local Google sign-ins for quota checks across account switches. Run `agy-family login` once with the bound account, inspect with `agy-family login --status`, and remove with `agy-family logout`. The official `agy` manages credentials in a private directory on the device.
- Added a single-use admin refresh request and per-window age, source and verification details for Gemini and Claude. Empty, unverified or stale readings cannot trigger a new automatic quota lock.
- Added migration `0019_quota_windows.sql`. Upgrade the server alongside the client to retain the original observation time when only part of a quota report changes.
- Restored the upgrade notice for outdated clients on Node.js 22.13 by using portable SQLite placeholders in the sync route.

For live checks, use an official `agy` 1.5.28+ executable supplied by the IDE or installed separately. The optional separate sign-in requires isolated file storage. A desktop installation without a usable `agy` can still sync usage. If Google returns `#3501`, the client preserves previous quota readings and their timestamps.

## [0.7.8] - 2026-12-13

### Fixed
- **Cloudflare Workers Free Tier `1101` on `OPTIONS` preflight & cold-start schema migration (PR `#28` by `@hanminggui`, hardened in `ca6a61d` & `3f46e39`)** (`packages/worker/src/index.mjs`, `packages/server-core/src/schema.mjs`, `packages/server-core/src/http-utils.mjs`, `packages/server-core/src/index.mjs`, `packages/server-node/src/server.mjs`):
  - Dropped response bodies and `Content-Type` on Fetch null-body statuses (`101`/`204`/`205`/`304`) and handled `OPTIONS` preflight ahead of `env.DB` binding so CORS preflights never throw `1101` even when D1 is unavailable.
  - Added a `schema_version` sentinel (`ensureSchemaVersioned`) reducing steady-state Worker cold starts from ~45 D1 queries to 1, removed cross-request migration promise sharing, batched `SCHEMA_STATEMENTS` + missing legacy `ALTER TABLE` statements via `db.batch()`, added `PRAGMA table_info(...)` pre-checks, restricted swallowed errors strictly to `duplicate column name` / `no such table` so transient DB glitches never poison the sentinel or trigger DDL storms, hid `schema_version` from `loadSettings()`, and switched Node background jobs to `ensureSchemaVersioned()`.
  - Wrapped Worker and `createApp()` init prologues in retryable `503` + `Retry-After: 5` responses honoring same-origin CORS boundaries (`/api/admin*`, `/api/auth*`, `/api/member/status`, including `/api/member/status` `401`/`429`) and structured error logging.
- **Cross-DB fork deduplication for `t3code` & `acp` + smooth upgrade transition (`#26`, PR `#27` by `@WenChao22`, `3f46e39`)** (`packages/core/src/scanner.mjs`, `packages/core/src/sync.mjs`, `packages/server-core/src/routes/sync.mjs`):
  - Extended hosted step fingerprinting and fork deduplication to `t3code` and `acp` (`SCAN_CACHE_VERSION = 7`) and made parent-vs-fork ordering deterministic on Linux (`birthtimeMs === 0`) using earliest step timestamp, entry count, and session key tie-breakers.
  - Added a one-time verified `<= 0.7.7` → `>= 0.7.8` re-baseline for devices with `t3code`/`acp` history (requiring unchanged `dbFiles` and no prior version downgrade) so upgrading users automatically correct previously inflated buckets/watermarks without false `session.wipe`/`odometer.shrink`/`bucket.rollback` alerts or 15-minute coverage backoff.
- **IEEE-754 order-sensitive float residue in `resolveFamilyQuotas` (`#21` follow-up, `80fdd64`)** (`packages/server-core/src/stats/quota-reconcile.mjs`):
  - Rounded `pinnedSum` before the `<= 100` branch so exact `100%` splits (e.g. `[33.2, 33.6, 33.2, null]`) stay permutation-invariant while preserving normalization for genuine over-allocations.
- **Dual-pool coverage, alerts, auto-lock & display consistency (`3f46e39`)** (`packages/server-core/`, `packages/cli/`):
  - Scoped `0%`-share coverage skips to usage within the evaluated pool so Gemini-only members with `0%` Claude never stall Claude reconciliation or defer peers' auto-locks.
  - Evaluated subscription threshold alerts per pool and scoped top-level provisionality to the limiting pool so coverage lag on one pool never swallows confirmed locks or alerts on the other; prioritized `over` strictly before `warn` on rounded `100%` ties; kept explicitly unlimited pools unlocked even before their weekly gauge arrives; isolated per-pool `pendingMembers`.
  - Attached `lock.poolQuota` on single-pool locks, persisted `limitingQuotaPool` in `lock-state.json`, fixed `PreInvocation` block messages / board tooltips / personal banner pool limits, and fixed `agy-family status`/`sync` and board display for unlimited + `0%` single-pool combinations.

### Improved
- **Per-pool aware Admin quota budget bar & batch quota editor (`3f46e39`)** (`packages/server-core/src/ui/script-admin.mjs`, `packages/server-core/src/ui/styles-modals.mjs`):
  - Added **Default / Gemini / Claude** scope tabs, live cross-scope `<= 100%` validation across create/edit/batch flows, inline per-pool override badges, and an optional **"Clear pool overrides"** toggle (auto-enabled on conflicting "Split evenly" actions) so admins can inspect and batch-drag each pool's 100% budget cleanly.

## [0.7.7] - 2026-12-13

### Added
- **Per-pool member shares in subscription mode (`#20`, PR `#23` by `@LemonYangZW`)** (`packages/worker/migrations/0017_member_pool_quota.sql`, `packages/server-core/`, `packages/cli/`):
  - Added optional `quota_pct_gemini` and `quota_pct_3p` member share overrides (`NULL` inherits `quota_pct`, explicit `0` disables that pool), with independent ≤ 100% validation per scope, per-pool coverage exemption, per-pool auto-lock scoping, Admin Console edit fields, dashboard/detail/`/family` per-pool display, and CLI `agy-family invite --quota-gemini <pct> --quota-claude <pct>`.
- **Family-level unlimited subscription pools (PR `#24` by `@LemonYangZW`)** (`packages/server-core/`, `packages/cli/src/hook.mjs`):
  - Added `settings.unlimitedQuotaPools` (`['gemini' | 'thirdParty']`) and Admin Console toggles so a weekly pool can continue tracking usage while never triggering over-quota, alerts, pending banners, or auto-locks (explicit per-member USD caps still apply).
- **Opt-in full-sync verification before auto-locking (`#22` Step 1, PR `#25` by `@moprodna`)** (`packages/server-core/`, `packages/cli/src/hook.mjs`):
  - Added `settings.autoLockRequireFullSync` (default `false`) under **Quotas & rules → Auto-lock** to defer all provisional subscription overages per pool until peers sync, sending dedicated `quota.subscription.provisional` alerts while keeping confirmed pool locks, manual locks, manager exemptions, and USD caps unchanged.

### Fixed
- **Cross-feature interactions & edge cases (`670155c`)** (`packages/server-core/`, `packages/cli/src/hook.mjs`):
  - Scoped per-pool `quotaPct` onto expanded `autoLockRequireFullSync` alerts, rendered `不限量 / ∞` cleanly when all available pools are unlimited, skipped pending reconciliation banners for unlimited pools, passed `subDetailMember.quotaPct` in `buildMemberDetailPayload`, and preserved stored `quota_pct` on pool-only `PUT /api/admin/members/quotas` updates.

## [0.7.6] - 2026-12-13

### Fixed
- **Antigravity 2.x standalone IDE account detection & Desktop/IDE coexistence (`#19`)** (`packages/core/src/account.mjs`, `packages/core/src/quota.mjs`, `packages/cli/src/prompt.mjs`, `packages/cli/src/hook.mjs`, `packages/cli/src/client-state.mjs`):
  - Added `Antigravity IDE/User/globalStorage/state.vscdb` discovery ahead of 1.x `Antigravity` across macOS, Windows, and Linux, and added read-only parsing of 2.x extension state (`google.google-antigravity` → `antigravity-storage` → `agy.onboarding.lastLoginUsername` / `agy.auth.email`, handling both SQLite `TEXT` and `BLOB` values) alongside 1.x `antigravityAuthStatus`.
  - Evaluated Desktop App `app_storage.json` and IDE `state.vscdb` together instead of short-circuiting on Desktop App so a stale Desktop App account never marks an active Antigravity 2.x IDE family login as `mismatch`.
  - Extended `readLocalActiveEmailHint` (`agy-family ls`), `discoverLocalAccountCandidates`, and multi-group `PreInvocation` surface routing (`ide` vs `desktop` vs `cli`) so Desktop App and Antigravity 2.x IDE can hold different family or personal accounts on the same machine without cross-surface misblocking.
- **Exact family quota remainder splitting without `0.1%` floor inflation (`#21`)** (`packages/server-core/src/stats/quota-reconcile.mjs`, `packages/server-core/src/stats/pricing-format.mjs`, `packages/server-core/src/stats/board.mjs`, `packages/server-core/src/routes/admin.mjs`):
  - Preserved exact floating-point shares inside `resolveFamilyQuotas` and removed the artificial `0.1%` floor so 6-way (`100/6`), 3-way (`100/3`), full-pinned (`[100, null×5]` → `[100, 0×5]`), and tiny-remainder (`[99.9, null×5]` → `[99.9, 0.02×5]`) splits always sum to exact `100.0%` and evaluate downstream thresholds accurately without over-allocating.
  - Added `roundQuotaDisplayPct` at API/UI display boundaries to keep clean 1-decimal rendering for normal shares while preventing tiny positive shares (`0.02%`) from collapsing to `0%`.

### Improved
- **Safer `usage_since` defaults, UI ergonomics & future-date validation (`#18`)** (`packages/server-core/src/routes/admin.mjs`, `packages/server-core/src/ui/`, `packages/cli/bin/agy-family.mjs`):
  - Changed `POST /api/admin/members` to default omitted `usageSince` to `null` (preserving in-cycle history during initial board setup), added support for `usageSince: "now"` (and `agy-family invite --since now`), and added an opt-in **"Count usage from now only"** checkbox (unchecked by default) in the Admin Add Member form.
  - Rejected future `usageSince` timestamps (`> now + 5m`) with HTTP `400`, and added a confirmation prompt (`window.confirm`) before executing destructive `purgeBeforeUsageSince` deletion in Admin member editing.

## [0.7.5] - 2026-12-12

### Added
- **Member usage attribution cutoff (`usage_since`, `#16`)** (`packages/worker/migrations/0016_member_usage_since.sql`, `packages/server-core/`, `packages/core/src/sync.mjs`, `packages/cli/`):
  - New members automatically default to `usage_since = created_at` (existing legacy members remain `NULL` with full history intact), ignoring local pre-join buckets before `floor(usage_since / 1h)` while cleanly ACKing them so `usageThroughAt` coverage advances and legacy clients never loop in `pending-buckets.json`.
  - Added Admin Console controls (`usageSince` in board timezone + `purgeBeforeUsageSince` checkbox with automatic `quota_solo_baselines` / `quota_solo_samples` cleanup and form-cancel reset) and `agy-family invite --since <ISO|YYYY-MM-DD|none>`.
  - Narrowed client uploads after account attribution and added automatic `synced-hashes.json` / `pending-buckets.json` reconciliation so moving `usage_since` earlier or clearing it to `null` backfills automatically on the next delta sync.
- **Full multi-family-group client support (`#17`)** (`packages/cli/src/client-state.mjs`, `packages/cli/src/pending-sync.mjs`, `packages/cli/src/hook.mjs`, `packages/cli/bin/agy-family.mjs`, `packages/cli/src/host.mjs`, `packages/core/src/quota.mjs`, `packages/core/src/sync-interval.mjs`):
  - Losslessly upgraded `client.json` to v2 `memberships[]` (mirroring active top-level fields for full backward compatibility) with isolated per-membership state directories (`~/.config/agy-family/memberships/<id>/`), cross-process SQLite config locking (`client-config.lock.db`), and Windows `EBUSY`-safe cleanup.
  - Distinct bound Google emails across multiple boards now coexist automatically without silent overwrite; same-email or unbound conflicts raise `MEMBERSHIP_CONFLICT` unless `--force` is passed (with interactive confirmation in TTY).
  - Enabled automatic per-account routing in `PreInvocation` (with fail-closed protection when active account cannot be detected, while confirmed personal accounts pass through), concurrent multi-group `/family sync`, multi-group `Stop` / `drain-pending` fan-out, per-board `statusline` matching, zero cross-board quota leakage, and multi-group `ls`, `open`, `status`, `audit`, and `leave [group|--all]`.

## [0.7.4] - 2026-12-11

### Fixed
- **Turn-boundary-only PreInvocation interception & clock-skew-immune lock cache** (`packages/cli/src/hook.mjs`, `packages/cli/src/client-state.mjs`, `packages/cli/bin/agy-family.mjs`, `packages/server-core/src/routes/sync.mjs`):
  - Restricted `PreInvocation` hard blocks to clean turn boundaries (`invocationNum === 0`) so in-progress multi-step tool turns close cleanly instead of leaving broken trajectories or triggering 20+ consecutive `Error` loops in Antigravity Desktop IDE (e.g. Turbo mode).
  - Synced `lock-state.json` on every CLI/background upload via `writeLockStateFromSyncResult`, separated local `checkedAt` from server `serverSyncedAt` so PC clock skew can never let an old lock snapshot override a newer unlock, included `member.role` on `POST /api/sync`, and increased locked `/api/member/status` timeout to `3000ms` (with `10s` error backoff).
- **Context-compaction summary accounting & 0%-quota coverage** (`packages/core/src/scanner.mjs`, `packages/server-core/src/usage-coverage.mjs`):
  - Included Antigravity context compaction / summarization LLM calls (`step_type = 23`) in local usage scans (`SCAN_CACHE_VERSION = 6`).
  - Exempted `0%`-quota members with zero cycle usage from stalling family pool reconciliation (`quotaProvisional`), even if they have historical devices registered; any actual usage still immediately re-enters coverage and triggers over-quota protection.

### Improved
- **Three-state member presence (`online` / `idle` / `offline`)** (`packages/server-core/src/stats/board.mjs`, `packages/server-core/src/ui/`):
  - Separated real-time online detection (`max(15 min, syncIntervalSeconds * 2)`) from the long-term silent alarm threshold (`offlineAlertHours`, default 48h), rendering distinct green (`online`), hollow muted (`idle`), and warn (`offline`) indicators across the dashboard, member details, and CSV export.

## [0.7.3] - 2026-12-11

### Fixed
- **Sync 15-minute backoff death loop & frozen device coverage after single-chat deletion** (`packages/core/src/sync.mjs`, `packages/cli/src/client-state.mjs`, `packages/cli/src/pending-sync.mjs`, `packages/server-core/src/routes/sync.mjs`, `packages/core/src/scanner.mjs`, `packages/core/src/account.mjs`):
  - Confirmed accepted rolled-back bucket fingerprints on the client so deleting or compacting a historical chat no longer traps `pending-buckets.json` in a 31-day retry loop while the server safely preserves high-water `MAX()` totals.
  - Reset `pending-sync` backoff timer (`retry_at = 0`) whenever a new conversation turn finishes (`Stop` hook), and polled backoff sleeps in 5s slices so active sessions immediately resume syncing at `syncIntervalSeconds`.
  - Stopped freezing `usageThroughAt` on non-material or past-hour rollbacks whose `MAX()` high-water mark is already locked in storage, and automatically rescued legacy `v0.6.43`–`v0.7.2` clients stuck in the 15-minute loop without requiring an immediate CLI upgrade.
  - Added a `1500ms` SQLite `busy_timeout` on read-only conversation and IDE state DB scans to avoid transient Windows WAL checkpoint lock failures.
- **Windows CLI-only active account verification (`#15`)** (`packages/core/src/system-credential.mjs`, `packages/core/src/account.mjs`, `packages/core/src/quota.mjs`, `packages/core/src/sync.mjs`, `packages/cli/bin/agy-family.mjs`):
  - Extracted a zero-cycle read-only OS credential reader (`system-credential.mjs`) and added a Windows Credential Manager (`gemini:antigravity`) fallback to `detectLocalActiveAccountHash` and `readLocalActiveEmailHint` when IDE/CLI token files are absent, without touching `family-quota-auth.json` or triggering macOS Keychain prompts.
  - Cached only the SHA-256 email hash in `active-account.json` (`systemCred`, 5-minute TTL + instant invalidation when `%APPDATA%\Antigravity\credential-user-scope` changes; manual `sync` / `sync --dry-run` always reads live) and recorded captured `statusLine` email hashes into the local cache.

### Improved
- **Structured quota hover popover card** (`packages/server-core/src/ui/markup.mjs`, `packages/server-core/src/ui/styles-modals.mjs`, `packages/server-core/src/ui/script-board.mjs`, `packages/server-core/src/ui/script-controls.mjs`):
  - Replaced native browser `title` tooltips on member quota bars with a themed `#agfTipCard` popover displaying dual Gemini/Claude pool breakdown bars, lock state, pending sync notes, and automatic cleanup on table re-render.

## [0.7.2] - 2026-12-10

### Added
- **Dashboard navbar update indicator & dedicated upgrade modal** (`packages/server-core/src/release-check.mjs`, `packages/server-core/src/index.mjs`, `packages/server-core/src/ui/`):
  - Added an isolate-cached `GET /api/release/latest` endpoint (1h TTL, zero D1 writes, npm registry primary with GitHub Releases fallback, opt-out via `DISABLE_UPDATE_CHECK=1`) that highlights the top-left version pill (`● vX.Y.Z → vA.B.C`) and Admin sidebar version button when a newer version is available.
  - Clicking the version pill opens a dedicated **Version & Updates** modal showing release notes, recheck action, copyable `agy-family update --server` / AI upgrade prompt / `agy-family update`, and one-click cloud deploy when configured.
- **One-click cloud Deploy Hook upgrade (`POST /api/admin/upgrade`)** (`packages/server-core/src/routes/admin.mjs`, `packages/worker/src/index.mjs`, `packages/server-node/src/server.mjs`):
  - Supported configuring an HTTPS Deploy Hook URL + optional secret Bearer Token in Admin Console (`Quotas & Rules → Advanced`) or via `DEPLOY_HOOK_URL` / `DEPLOY_HOOK_TOKEN` env vars (compatible with Cloudflare Workers Builds Deploy Hooks, Docker Watchtower / Coolify / Portainer, etc.).
  - Enforced strict SSRF URL validation, `redirect: 'manual'`, server-side secret masking (raw token never returned to browsers), 30s trigger cooldown, and automatic `/health` polling until the new version comes online.

## [0.7.1] - 2026-12-10

### Added
- **Interactive batch quota editor & 100% total cap enforcement** (`packages/server-core/src/routes/admin.mjs`, `packages/server-core/src/ui/script-admin.mjs`, `packages/server-core/src/ui/styles-modals.mjs`):
  - Enforced a hard `<= 100%` total pinned quota cap across create, edit, resume, and a new atomic `PUT /api/admin/members/quotas` batch endpoint, with live remaining-budget bars, per-input headroom hints, and one-click ceiling fill buttons.
  - Added an inline batch quota editor featuring a draggable multi-segment allocation bar (with live split tooltips), vertically stacked per-member sliders that proportionally rebalance peers to stay `<= 100%`, unified `%` numeric pills, and an all-active `Split evenly` (`一键均分`) action.
- **Personal member status banner (`#myStatusBanner`) & manual-lock edit reminder** (`packages/server-core/src/ui/markup.mjs`, `packages/server-core/src/ui/script-board.mjs`, `packages/server-core/src/ui/script-admin.mjs`):
  - Displays actionable self-service guidance at the top of the board for locked members (pool scope, reset countdown, alternative pool / personal account tip) and version-blocked clients (with one-click copy update command), remaining hidden when healthy.
  - Added an inline amber checkbox in the member edit form when editing a manually locked member so raising quota can optionally restore `auto` policy on save.
- **Idle coverage heartbeat & quieter board presentation** (`packages/cli/bin/agy-family.mjs`, `packages/server-core/src/ui/script-board.mjs`):
  - Decoupled member coverage heartbeats (`last-idle-coverage-push.json`, every 10 minutes) from master quota pushes so active idle machines (including the family manager) keep `usageThroughAt` fresh without stalling peer reconciliation.
  - Quieted collapsed member table headers to `周池` (`Weekly`) and moved long pending-sync member lists into tooltips.

### Fixed
- **Windows `/family open` browser launch inside hooks** (`packages/cli/src/browser.mjs`):
  - Switched browser opening on Windows to synchronous `spawnSync` via native Win32 `rundll32.exe url.dll,FileProtocolHandler` (with synchronous PowerShell `$env:AGY_FAMILY_OPEN_URL` and `cmd start` fallbacks) so Antigravity hook Job Objects no longer terminate async launcher processes before the browser opens.
- **Single-chat deletion false-alarm reduction & inline admin dismiss** (`packages/server-core/src/routes/sync.mjs`, `packages/server-core/src/stats/board.mjs`, `packages/server-core/src/ui/script-board.mjs`, `packages/server-core/src/ui/script-admin.mjs`):
  - Downgraded routine single-chat sidebar cleanup (`1` vanished chat `< 120` steps without dummy padding or in-place shrinkage) to `severity: 'info'` (excluded from red `风险 N` badges and Webhook alerts) and added a one-click inline `忽略` (`Dismiss`) button in expanded member details for admins.

### Docs
- Added dedicated **Over-Quota Auto-Interception** sections to `README.md` and `README.en.md`.

## [0.7.0] - 2026-12-10

### Added
- **Provisional auto-lock unblock & explicit board lock states**: Enabled `auto-lock` to trigger on substantial reported usage even when peers are offline/idle (auto-releasing once peers sync if diluted below limit), and surfaced explicit badges (`已自动锁（仅限 Gemini 池）`, `暂缓自动锁（待 xxx 同步）`, `已手动锁`) on both the board and member details.
- **Direct browser launch from `/family open`**: Wired `/family open` in `hook.mjs` to auto-open the one-time ticket URL in the default browser (unless `--link` is passed) and removed noisy `（0 Tokens）` copy from user-facing CLI/hook messages.

## [0.6.62] - 2026-12-10

### Fixed
- **Cloudflare Worker `__name is not defined` browser error when expanding member details** (`packages/server-core/src/ui/version-recovery.mjs`, `packages/server-core/src/ui/script-core.mjs`):
  - Removed nested named helper arrows inside `renderVersionReports` (which is serialized into browser HTML via `Function.prototype.toString()`) so Wrangler's esbuild `keepNames` transform no longer injects `__name(...)` calls into the browser script, and added a defense-in-depth `const __name = (target) => target;` guard plus a unit test preventing regression.

## [0.6.61] - 2026-12-10

### Changed
- **Refined member detail "Quota limits & history" column typography & grouping** (`packages/server-core/src/ui/script-board.mjs`, `packages/server-core/src/ui/styles-modals.mjs`):
  - Placed each weekly quota pool (`Gemini 周限额` / `Claude 周限额`) in a compact inset card with vertically centered status badge, progress bar directly under the header ratio, and a clean 2-slot metadata row underneath (replacing the wide full-width parenthesis + middle-dot text wrap with an inline `含待同步` chip and right-aligned reset countdown).
  - Grouped historical usage rows (`今日` / `近 7 天`) inside a dedicated inset container (`历史用量占比`) for cleaner visual hierarchy and rhythm above the 2×2 token breakdown tiles.

## [0.6.60] - 2026-12-10

### Changed
- **Refined device version-update / recovery cards** (`packages/server-core/src/ui/version-recovery.mjs`, `packages/server-core/src/ui/styles-modals.mjs`):
  - Replaced the flat inline text block in member detail drawers and admin member cards with structured status-tinted cards (`需要更新` amber / `同步受阻` crimson / `已恢复同步` emerald), compact device ID badge + timestamp header, monospace version comparison (`当前 vX.Y.Z → 要求 vA.B.C`), inline `agy-family update` command chip, and a balanced two-column action button row with icons.

### Fixed
- **Eliminated Node.js 22 `ExperimentalWarning: SQLite is an experimental feature` noise across CLI & self-host commands** (`packages/core/src/quiet-sqlite-warning.mjs`, `packages/cli/bin/agy-family.mjs`, `packages/cli/src/pending-sync.mjs`, `packages/cli/src/prompt.mjs`, `packages/core/src/scanner.mjs`, `packages/core/src/account.mjs`, `packages/server-node/src/db-sqlite.mjs`):
  - Removed hoisted static `import { DatabaseSync } from 'node:sqlite'` statements that ran before `agy-family.mjs`'s warning filter in ESM evaluation order, replacing them with lazy `loadSqliteSync()` / `loadSqliteAsync()` guarded by an idempotent `suppressSqliteExperimentalWarning()` wrapper (handling string, options-object, and Error warning forms while keeping all unrelated warnings intact).

## [0.6.59] - 2026-12-10

### Changed
- **Admin "Quotas & Rules" panel UI refresh** (`packages/server-core/src/ui/markup.mjs`, `packages/server-core/src/ui/styles-base.mjs`, `packages/server-core/src/ui/styles-modals.mjs`, `packages/server-core/src/ui/script-core.mjs`, `packages/server-core/src/ui/script-admin.mjs`, `packages/server-core/src/ui/script-controls.mjs`):
  - Replaced the two boolean privacy masking dropdowns (`页面邮箱显示` / `页面 IP 显示`) with accessible tactile `role="switch"` toggle rows that update inline masked preview pills (`xy***@gmail.com` / `104.233.*.*`) live.
  - Reorganized the rules panel into clean grouped sections (**General & Sync** with inline unit suffix, **Over-Quota Policy** 3-card radio selector with keyboard arrow navigation, **Access & Privacy** with 2-way segmented access mode toggle + privacy switches, **Reference Pricing** with embedded expandable editor, and **Advanced** with crisp rotated CSS chevron).
  - Compacted the top family-rules callout into an expandable 1-line summary bar and added a sticky bottom save bar with unsaved-changes indicator across desktop and mobile viewports (light & dark themes).

## [0.6.58] - 2026-12-10

### Added
- **Searchable minimum client version selector & dynamic `latest` auto-follow gate** (`packages/server-core/src/http-utils.mjs`, `packages/server-core/src/routes/admin.mjs`, `packages/server-core/src/routes/sync.mjs`, `packages/server-core/src/version-reports.mjs`, `packages/server-core/src/stats/board.mjs`, `packages/server-core/src/index.mjs`, `packages/server-core/src/ui/`):
  - Upgraded the Admin Console minimum client version input (`#setMinClientVer`) into a searchable combobox supporting quick presets (`不限制 / Unrestricted`, `最新版本 (latest)`), live type-to-filter across versions/keywords, keyboard navigation (`ArrowDown`/`ArrowUp`/`Enter`/`Escape`), custom semver input, one-click clear, and live device counts per version.
  - Added backend `"latest"` support for `settings.minClientVersion`: persists `"latest"` so the gate automatically tracks future server upgrades while resolving to the concrete `SERVER_VERSION` semver across `POST /api/sync`, `GET /api/member/status`, `GET /api/board`, and `deviceVersionReports` for 100% client compatibility.
  - Exposed `effectiveMinClientVersion` and `clientVersionOptions` (merged from `SERVER_VERSION`, live member/device versions with device counts, and recent milestone releases) on `GET /api/admin/overview`, along with an inline contextual hint showing how many registered devices fall below the selected gate.

### Fixed
- **Admin overview lock state parity** (`packages/server-core/src/routes/admin.mjs`):
  - Passed `quotaPct` and `subscriptionUsage` into `evaluateMemberLockState` during `GET /api/admin/overview` so per-pool and `0%` auto-lock states in the admin console match the board and sync endpoints.

## [0.6.57] - 2026-12-10

### Added
- **Dual-pool Gemini / Claude quota UI & exact-100% boundary (#11)** (`packages/server-core/src/stats/quota-reconcile.mjs`, `packages/server-core/src/routes/admin.mjs`, `packages/server-core/src/ui/script-board.mjs`, `packages/server-core/src/ui/styles-base.mjs`):
  - Split subscription-mode member progress bars, member status tags, top KPI quota pills, and member detail drawers into independent Gemini and Claude pools.
  - Tightened `over` threshold from `>= 100%` to `> 100%` across subscription and pool modes so consuming exactly `100%` of one's allocated share displays as `已满额 / Full` (`warn`) rather than over-quota; updated the default member color palette and single-reporter share ribbon labels to reduce visual confusion.
- **0% quota share for web-only Google Family members (#13)** (`packages/server-core/src/http-utils.mjs`, `packages/server-core/src/stats/quota-reconcile.mjs`, `packages/server-core/src/usage-coverage.mjs`, `packages/server-core/src/stats/board.mjs`, `packages/server-core/src/quota-alerts.mjs`, `packages/cli/bin/agy-family.mjs`, `packages/cli/src/hook.mjs`, `packages/server-core/src/ui/`):
  - Supported pinning members who only use Gemini Web / Google One to `0%` Antigravity quota share: excluded from automatic remainder splitting, weekly coverage blocking, and never-synced offline alerts, while immediately flagging `over` (with finite `quotaUsedPct`, webhook alerts, and full lock under `auto-lock`) if Antigravity usage occurs.
- **Per-pool model-aware auto-lock** (`packages/server-core/src/stats/caps-lock.mjs`, `packages/server-core/src/stats/board.mjs`, `packages/server-core/src/routes/sync.mjs`, `packages/server-core/src/quota-alerts.mjs`, `packages/cli/src/hook.mjs`, `packages/server-core/src/ui/script-board.mjs`):
  - Under `overQuotaAction: "auto-lock"` in dual-pool subscription mode, exceeding only one pool (e.g. the smaller Claude pool) scopes the lock via `lockedPools` so clients block that pool (and `auto`) with a clear switch-model prompt while allowing explicit models from the remaining healthy pool (e.g. Gemini) without triggering false `lock.bypassed` alerts. Manual locks, USD cap locks, dual-pool breaches, and `0%` member misuse remain full-locked.

### Fixed
- **Mobile admin settings modal scroll & background scroll lock (#12)** (`packages/server-core/src/ui/styles-modals.mjs`, `packages/server-core/src/ui/script-controls.mjs`):
  - Added `min-height: 0`, `overscroll-behavior: contain`, `touch-action`, `dvh` fallbacks, and synchronized `html/body.modal-open` scroll locking so the mobile Family Admin modal scrolls smoothly without scroll-chaining the underlying page.

## [0.6.56] - 2026-12-09

### Fixed
- **Antigravity 2.0 `/family` skill discovery & legacy migration (#10)** (`packages/cli/src/hook.mjs`, `packages/cli/bin/agy-family.mjs`, `skills/agy-family/SKILL.md`, `skills/agy-family/REFERENCE.md`):
  - Changed the managed `/family` skill install path from `~/.gemini/skills/family/SKILL.md` to `~/.gemini/config/skills/family/SKILL.md`, which is the canonical global skills directory discovered by Antigravity 2.0 Desktop App, Antigravity CLI, and Antigravity IDE.
  - Installing/updating automatically cleans up an older managed copy at `~/.gemini/skills/family/SKILL.md` (only when it carries the `<!-- agy-family: managed skill -->` marker, preserving any user-authored skill), and `agy-family hook status` reports a migration hint if only the legacy path is present.
- **Zero-token `/family` `PreInvocation` hook interception & reminder compatibility (#10)** (`packages/cli/src/hook.mjs`, `packages/cli/src/version-notice.mjs`, `packages/cli/bin/agy-family.mjs`):
  - Switched zero-token `/family` hook responses from `systemMessage.metadata.user_markdown` to `errorMessage.userMessage` with `terminationBehavior: "terminate"`, avoiding a protobuf map-walker panic (`type mismatch: cannot convert string to message`) in newer Antigravity App/CLI runtimes that previously caused the hook to fail open and fall through to the LLM.
  - Removed the `metadata` map from non-blocking over-quota and version-lag `PreInvocation` reminders (`systemMessage` without `metadata`, `terminationBehavior: ""`), reformatted inline hook outputs as clean plain text (free of raw Markdown syntax and ANSI escapes across Desktop App, IDE, and CLI), and stripped optional UTF-8 BOM / zero-width characters from hook stdin payloads and slash inputs.

## [0.6.55] - 2026-12-09

### Added
- **Per-device version update reminders, manual recovery guides & cross-window replay (#7, #8)** (`packages/server-core/src/version-reports.mjs`, `packages/server-core/src/ui/version-recovery.mjs`, `packages/core/src/version-recovery.mjs`, `packages/cli/src/client-state.mjs`, `packages/cli/src/replay-totals.mjs`, `packages/worker/migrations/0015_device_version_state.sql`):
  - Added lightweight `device_version_state` tracking (including first-contact `426` blocks, concurrency-safe `block_revision`, and automatic recovery once a compliant full sync succeeds) with zero extra D1 reads/writes on ordinary steady-state syncs.
  - Added per-member/admin-only update badges on the board, per-device version reports with collision-safe partial device suffixes, and one-click copy buttons for `agy-family update` and secret-free AI assistant recovery instructions.
  - Added `updateRequired: true` on `426 CLIENT_VERSION_TOO_OLD` responses and consistent 4-step manual recovery guidance in CLI and `/family` hooks.
  - Added locally scoped `pending-buckets.json`, step-digest union reconciliation (`replay-totals.json`), and 400-day horizon archival (`expired-buckets.json`) so usage blocked by `426` or interrupted mid-batch is recovered cleanly without double-counting or cross-account leakage; isolated `sync --dry-run` from local state writes.

### Fixed
- **Windows hidden PowerShell credential lookup (#9)** (`packages/core/src/cloud-quota.mjs`):
  - Passed `windowsHide: platform === 'win32'` to `readAntigravitySystemCredentialSecret` so background quota refreshes on Windows no longer flash a transient PowerShell console window.
- **0015 historical migration & recovery UI polish** (`packages/worker/migrations/0015_device_version_state.sql`, `packages/server-core/src/schema.mjs`, `packages/server-core/src/ui/version-recovery.mjs`):
  - Preserved newer post-block successful sync records during historical `version.blocked` backfill, prevented `"0 devices need updating"` summaries when only recovered devices remain, guarded null `observedAt` timestamps, and styled recovery copy buttons cleanly.

## [0.6.54] - 2026-12-08

### Added
- **Hosted Antigravity frontend usage scanning — Orca, T3 Code & standalone ACP (#5, #6)** (`packages/core/src/scanner.mjs`, `packages/core/src/usage-sources.mjs`, `packages/core/src/buckets.mjs`, `packages/core/src/protobuf.mjs`, `packages/server-core/src/`):
  - Added read-only conversation database discovery across macOS, Windows (including cross-volume Orca fallback), and Linux for **Orca** (`agy-sessions/<slot>/conversations` and legacy shared ACP homes), **T3 Code** (`~/.t3/{userdata,dev}/providers/antigravity/<hash>/antigravity-acp/conversations`, honoring `T3CODE_HOME`), and standalone **ACP** (`~/.gemini/antigravity-acp/conversations`, honoring `GEMINI_HOME`), while keeping the three native Desktop/IDE/CLI roots intact.
  - Propagated `orca`, `t3code`, and `acp` source labels end-to-end across hourly buckets, server ingestion, board/member breakdowns, responsive on-demand source filter pills, and CSV exports.
  - Upgraded `SCAN_CACHE_VERSION` from `3` to `5` with compact 22-char `base64url` step fingerprints and Orca migration/fork reconciliation so moved or forked sessions preserve their original source and session watermarks without double-counting or false `session.wipe` alerts.
- **Per-root read-only hosted auth verification & explicit Keychain opt-in** (`packages/core/src/account.mjs`, `packages/core/src/scanner.mjs`, `packages/core/src/sync.mjs`, `packages/cli/bin/agy-family.mjs`):
  - Added `inspectHostedRootAuth` (reading local `settings.json` and `antigravity-oauth-token` / `acp_token.json`, plus native `antigravity-cli/antigravity-oauth-token`): bound family members automatically include token-verified T3 Code / file-token Orca / ACP profiles, automatically exclude explicit API-key profiles (`gemini-api-key` / `agent-platform`) and mismatched Google accounts, and safely skip unverified Keychain-backed hosted stores with a clear CLI notice (or opt in via `agy-family trust-hosted on` / `sync --trust-hosted`).

### Fixed
- **Bound-mode coverage & odometer safety with hosted stores** (`packages/core/src/scanner.mjs`, `packages/cli/src/client-state.mjs`, `packages/server-core/src/routes/admin.mjs`, `packages/server-core/src/routes/sync.mjs`):
  - Skipping unverified hosted DBs under bound-account mode no longer marks `scan.complete = false`, keeping native `odometer`, `usageThroughAt`, family quota reconciliation, and `drain-pending` healthy.
  - Reset `device_odometers` alongside `device_sync_coverage` when an admin changes a member's email binding so transitioning from unbound to bound never fires false `odometer.shrink` alerts.
  - Preflight `/api/auth/me` binding check runs only when `memberId` is missing or when unbound with local hosted DBs, avoiding redundant requests on periodic syncs; benign `~/.gemini` symlinks and hardlinked backups stay native while aliases into hosted stores are classified and deduplicated cleanly.

## [0.6.53] - 2026-12-07

### Added
- **Standalone Antigravity IDE conversation scanning (`packages/core/src/scanner.mjs`, `packages/core/src/sync.mjs`)**:
  - Added `~/.gemini/antigravity-ide/conversations` alongside `~/.gemini/antigravity/conversations` and `~/.gemini/antigravity-cli/conversations`, with distinct `rootId: "ide"` session-watermark hashing so identical conversation filenames across App and IDE never collide.
- **Multi-account shared quota refresh while switched to personal accounts (`packages/core/src/cloud-quota.mjs`, `packages/core/src/quota.mjs`, `packages/core/src/sync.mjs`, `packages/cli/src/hook.mjs`, `packages/cli/bin/agy-family.mjs`)**:
  - Added a strictly local `0o600` bound-family quota vault (`~/.config/agy-family/family-quota-auth.json`, keyed by `expectedEmailHash`, zero plaintext email, automatically deleted on `/family leave` and `agy-family uninstall`) so members temporarily switched to a personal Google account (`mismatch`) still keep the shared family pool fresh without ever counting or uploading personal usage.
  - Added zero-secret read-only fallback to `~/.gemini/config/agy-bar/quota-cache.json` matched strictly by `sha1(email).slice(0, 12)` (`agyBarKey`) when `agy-bar` has a newer refresh for the same bound family account.

### Fixed
- **Client-side early-reset cache guard (`packages/core/src/quota.mjs`)**:
  - Aligned `pickFresherQuotaBucket` with server-side `reconcileQuotaBucket` so a resetless `100%` observation strictly newer than 5 minutes supersedes a stale unexpired cached low quota instead of holding it on the client.

### Refactored
- **Modularized core `server-core` monoliths (`packages/server-core/src/`)**:
  - Split `stats.mjs` (3,033 lines → 8-line re-export barrel) into `stats/{pricing-format,quota-reconcile,caps-lock,board,audit-diagnostics}.mjs`.
  - Split `index.mjs` (3,719 lines → 198-line router) into `http-utils.mjs`, `quota-alerts.mjs`, and `routes/{auth,sync,admin}.mjs`.
  - Split `ui.mjs` (7,343 lines → 58-line composer) into `ui/{styles-base,styles-modals,markup,script-core,script-board,script-admin,script-controls}.mjs` with byte-identical HTML output and 100% backward-compatible pure-ESM Cloudflare Worker exports.

## [0.6.52] - 2026-12-07

### Fixed
- **Early quota reset without `resetTime` (`packages/server-core/src/stats.mjs`)**:
  - Updated `reconcileQuotaBucket` so a strictly newer `100%` (`>= 99.5%`) full-reset observation with `resetTime: null` cleanly supersedes a stale low-remaining snapshot whose cached `resetAt` has not elapsed yet (with a 5-minute master/self and 15-minute peer grace window to keep short propagation races monotonic).

## [0.6.51] - 2026-12-07

### Added
- **3-tier over-quota client enforcement, manual member locking, and lock-bypass audit alerts (`packages/server-core/src/schema.mjs`, `packages/server-core/src/stats.mjs`, `packages/server-core/src/index.mjs`, `packages/server-core/src/ui.mjs`, `packages/core/src/sync.mjs`, `packages/cli/src/hook.mjs`, `packages/worker/migrations/0014_member_lock_policy.sql`)**:
  - Added global `overQuotaAction` policy in Admin Console -> Quotas & Rules with 3 modes: **`notify`** (default, warn only), **`auto-lock`** (auto-block clients when confirmed over quota, auto-recovering on reset), and **`manual-lock`** (block manually locked members only).
  - Added per-member `lock_mode` (`auto` / `locked` / `unlocked`), `lock_reason`, `lock_until`, and `locked_at` with one-click **Lock / Unlock** buttons in Admin Console -> Members (auto-locked unlock grants a cycle-scoped exemption until `resetAt`), board locked badges, and `/family` locked indicators.
  - Added authenticated `GET /api/member/status` (`allowCors: false`) and IDE / Antigravity 2.0 App / CLI `PreInvocation` enforcement using `terminationBehavior: "terminate"` + sanitized `errorMessage` (0 tokens): blocks bound family accounts while automatically passing through personal non-family accounts (`mismatch`), `/family` slash commands, managers (exempt from auto-lock), and provisional quota estimates, plus mid-turn loop protection (`invocationNum > 0`).
  - Added `lock.bypassed` high-severity integrity event & deduped Webhook alert (with 3-minute in-flight grace window) when a locked member continues reporting fresh usage on the bound family account.

## [0.6.50] - 2026-12-07

### Fixed
- **Preserve verified member quota snapshots across temporary non-family account switches & weight pool shares by pricing-engine USD (`packages/server-core/src/stats.mjs`, `packages/server-core/src/index.mjs`, `packages/server-core/src/usage-coverage.mjs`)**:
  - Stopped `reconcileFamilySubscriptionQuota` from discarding a bound member's previously verified `member:<id>` snapshot when they later temporarily switch to a non-family personal account (`mismatch`), preventing the shared family pool from rolling back to older `master` snapshots.
  - Hardened `POST /api/sync` and `PATCH /api/admin/members/:id` so bound member quota rows are written only when verified (`sync-verified`), unbound regular member rows are isolated (`sync-unbound`), and rebinding/clearing a member's email immediately purges their prior `member:<id>` row.
  - Switched per-member shared-pool share attribution from unweighted raw tokens (`input + output + cacheRead`) to exact pricing-engine USD cost (`inputUsd + outputUsd + cacheReadUsd`, falling back to `tokens`/`steps` only when priced USD is zero), preventing high prompt-cache workloads or cheaper models from being over-blamed for pool drops.

## [0.6.49] - 2026-12-05

### Added
- **Zero-extra-request client version-lag reminders (`packages/cli/src/version-notice.mjs`, `packages/cli/src/hook.mjs`, `packages/cli/bin/agy-family.mjs`, `packages/server-core/src/index.mjs`, `packages/core/src/sync.mjs`)**:
  - `POST /api/sync` now returns `serverVersion` and `minClientVersion` on both `200` and `426` responses with zero extra DB or network requests.
  - Added strict `X.Y.Z` semver validation and tiered cooldown reminders in Antigravity IDE / `agy` CLI `PreInvocation` hooks (**24h** for normal lag, immediate escalation + **2h** cooldown when blocked by the admin minimum-version gate `426`, automatically silent once upgraded).
  - Added upgrade hints to `/family`, `/family sync`, and terminal `agy-family sync` / `status` / `open` commands.

## [0.6.48] - 2026-12-04

### Improved
- **Compact member detail drawer & full Desktop / Tablet / Mobile responsive UI (`packages/server-core/src/ui.mjs`)**:
  - Rebalanced the expanded 3-column member detail drawer (moving device telemetry under **Models & devices** and tightening vertical padding/chart heights), reducing expanded panel height by ~35% (~415px → 271px) so sibling members remain visible without scrolling.
  - Unlocked natural vertical scrolling on viewports `< 1040px` and replaced `1fr` with `minmax(0, 1fr)` grid tracks to fix clipped panels on tablets (768px) and eliminate horizontal overflow on phones (390px).
  - Converted the member table into native stacked touch cards on mobile (`<= 640px`) with a tighter single-line brand header and mobile-friendly modals/date picker.

## [0.6.47] - 2026-12-04

### Fixed
- **Eliminated false-positive risk alerts on Google AI Pro Claude pool & non-family account switching (`packages/server-core/src/index.mjs`, `packages/server-core/src/stats.mjs`)**:
  - Floored weekly cycle start timestamps (`Math.floor((resetAt - 7d) / 1h) * 1h`) in Admin Audit diagnostics and Check B so the opening hour bucket of a fresh weekly cycle is never dropped.
  - Tuned acute and cycle unattributed-drop USD floors specifically for Google AI Pro's smaller Claude (`thirdParty`) pool (`$0.015/1%`, min `$0.25–$0.30`), preventing legitimate `$0.60+` Opus turns from falsely triggering `quota.unattributed` / `ghost.online` alerts.
  - Kept normal non-family account switching (`mismatch`) neutral (`切号免计`, `riskScore = 0`) when there is no unattributed shared-pool gap or drop overlap, escalating to suspect risk only when a genuine pool gap occurs.

## [0.6.46] - 2026-12-04

### Added
- **Single-member active-window drop-rate calibration (`packages/server-core/src/solo-rate.mjs`, `packages/server-core/src/index.mjs`, `packages/server-core/src/stats.mjs`, `packages/server-core/src/ui.mjs`, `packages/worker/migrations/0013_solo_rate_audit.sql`)**:
  - Tracks clean solo-active quota drop windows (strictly 1 active member reporting new pool usage while all peers are online/verified-idle, supporting gradual 1%–2% accumulation to `>= 3%` and 5-minute retroactive invalidation on late concurrent syncs).
  - Compares each member's rolling 30-day median `$/1%` and `tokens/1%` per pool against peer medians to surface Day-1 proportional under-reporting (e.g. `0.6×` modified clients) while protecting legitimate high cache-hit workloads.
  - Emits `rate.underreport` integrity events & deduped webhooks and surfaces per-member solo-rate badges and summary metrics directly in Admin Console -> Audit.

## [0.6.45] - 2026-12-04

### Added
- **Advanced anti-tamper guardrails (`packages/server-core/src/`, `packages/core/src/`, `packages/worker/migrations/0012_advanced_anti_tamper.sql`)**:
  - Added 14-day multi-drop time-slice intersection correlation (`quota_drop_snapshots` + `掉额重合 X/Y (Z%)` badges in Admin Audit).
  - Added anonymous per-conversation session odometer (`sessionWatermarks` via 12-hex SHA-256 of `deviceId|source:filename`) to detect individual conversation deletion (`session.wipe`) even when total steps grow.
  - Added admin-configurable minimum client version gate (`settings.minClientVersion`, HTTP `426 CLIENT_VERSION_TOO_OLD`, `version.blocked` audit logging).

## [0.6.44] - 2026-12-04

### Improved
- **Provisional quota progress & coverage hygiene (`packages/server-core/src/stats.mjs`, `packages/server-core/src/usage-coverage.mjs`, `packages/server-core/src/ui.mjs`)**: Kept provisional per-member progress bars visible whenever pool usage exists while withholding over-quota push alerts until devices catch up; prevented `mismatch` syncs and retired devices from stalling family coverage.

## [0.6.43] - 2026-12-03

### Added & Improved
- **Enhanced anti-tamper detection & suspect attribution (`packages/server-core/src/index.mjs`, `packages/server-core/src/stats.mjs`, `packages/server-core/src/ui.mjs`)**:
  - Upgraded shared-pool unattributed drop detection to reconcile **per model pool** (Gemini vs. Claude) and catch gradual cycle-level drains even when other members report activity, listing offline, `mismatch`, and Ghost Online (`在线但0上报`) suspects and pinpointing high-confidence suspects directly via `ghost.online` events.
  - Added collaborative quota outlier rejection (`quota.outlier`) to ignore physically impossible low-remaining quota snapshots conflicting with fresh master/peer observations and flag the offending member.
  - Added client payload anomaly (`payload.anomaly` for zero-token billed steps / implausibly shrunken tokens-per-step) and same-device client version downgrade (`version.downgrade`) detection.
  - Added a live **实时对账与责任人排查** (`auditDiagnostics`) card inside Admin Console -> 防篡改审计 showing per-pool coverage and per-member sync health sorted by risk score.
- **Per-device sync coverage & offline final-turn recovery (`packages/server-core/src/usage-coverage.mjs`, `packages/cli/src/pending-sync.mjs`, `packages/core/src/quota-display.mjs`, `packages/worker/migrations/0011_usage_coverage.sql`)**: Tracked per-device `usageThroughAt` coverage and provider pool change timestamps so quota drop attribution and alerts wait for pending member devices to sync, while coalescing `Stop` hook turns so offline final turns are recovered and counted exactly once.

## [0.6.42] - 2026-12-03

### Improved
- **Unified `agy-family update` upgrade UX (`packages/server-core/src/ui.mjs`, `packages/cli/src/hook.mjs`, `skills/agy-family/`)**: Simplified the dashboard upgrade modal, outdated client tooltips, and Agent Skill instructions to show the one-command `agy-family update` (and `agy-family update --server` for managers) flow.

## [0.6.41] - 2026-12-03

### Added
- **Dashboard GitHub navigation (`packages/server-core/src/ui.mjs`)**: Added a GitHub repository icon link (`https://github.com/xy-tuoren/agy-family`) to the top navigation bar alongside the language/theme controls and a matching GitHub link in the dashboard footer.

## [0.6.40] - 2026-12-03

### Security Hardening
- **Safe browser URL launching & ticket origin validation (`packages/core/src/sync.mjs`, `packages/cli/bin/agy-family.mjs`)**: Validated login ticket format and reconstructed canonical same-origin `http(s)://` `enterUrl` in `requestWebLoginTicket`, replaced `cmd /c start` on Windows with safe PowerShell `Start-Process` / `rundll32.exe` direct invocation (blocking shell metacharacter injection & non-HTTP schemes), and fixed `agy-family deploy --open` to read `ticket.enterUrl`.
- **Revokable admin sessions, brute-force rate limiting & CSRF tightening (`packages/server-core/src/index.mjs`, `packages/server-core/src/ui.mjs`, `packages/server-node/src/server.mjs`)**: Bound admin `HttpOnly` sessions to `sha256(AGY_FAMILY_ADMIN_KEY)` so rotating the key immediately revokes existing admin cookies; disabled cookie self-renewal on `POST /api/auth/admin-session`; moved dashboard admin login to `HttpOnly` cookies (removing `sessionStorage` key persistence); rate-limited failed auth attempts on `GET /api/auth/me`, `POST /api/sync`, and `GET /auth/enter`; tightened CSRF/logout origin checks; added HSTS headers on HTTPS; rejected protocol-relative `//` URLs and ignored spoofed proxy headers in `server-node` unless `TRUST_PROXY` is explicitly enabled; sanitized error responses and added streaming byte-capped JSON parsing + SQL upper bounds.
- **Webhook SSRF & sync integrity hardening (`packages/server-core/src/webhooks.mjs`, `packages/server-core/src/index.mjs`, `packages/server-core/src/stats.mjs`)**: Added numeric IPv4/IPv6 private, link-local, CGNAT, NAT64, IPv4-mapped (`::ffff:`), trailing-dot, embedded-credential, and non-443 port checks plus `redirect: 'error'` and an 8 KB response read cap; stopped trusting client `estUsd` on zero-token sync buckets, capped unknown model cardinality per sync, forced `source: 'sync'` on member quota syncs, and redacted raw `deviceId` to `#xxxx` on `/api/board/member/:id`.
- **Client privacy, OAuth, Windows hooks & supply-chain hardening (`packages/core/src/`, `packages/cli/src/`, `scripts/`, `docker-compose.yml`)**: Never emit plaintext master email in `accountLabel` or leak `master.json` quota across unrelated boards; send an opaque non-PII mismatch sentinel instead of personal account email hashes on account mismatch; allowlisted `ANTIGRAVITY_CLOUD_CODE_URL_OVERRIDE` to `https://*.googleapis.com` with `redirect: 'error'`; capped SQLite WAL output buffer allocations; pinned absolute Node paths in Windows hook/statusLine commands and `System32` binaries in ConPTY probe; isolated remote board strings from LLM `systemMessage` and stripped ANSI/Markdown injection; refused silent `expectedEmailHash` downgrade on sync; redacted `adminKey` by default in `host show`/`host ls --json`/`deploy` upgrades; pinned `wrangler@4`, hardened Docker default bind (`127.0.0.1`), `cap_drop: ALL`, `no-new-privileges`, `umask 077` `.env` creation, and `--proto '=https' --tlsv1.2` + optional SHA-256 verification in `scripts/install.sh`.

## [0.6.39] - 2026-12-03

### Added & Improved
- **Zero-dependency ↑/↓ interactive deploy & master bind wizard (`packages/cli/src/prompt.mjs`, `packages/cli/bin/agy-family.mjs`)**: First-time interactive `agy-family deploy` (and `agy-family master bind`) discovers deduplicated local Antigravity Desktop / CLI / bound-master emails and provides an `↑/↓` arrow-key menu to pick an existing email, enter another family manager email, or skip joining the local machine — completing Cloudflare Workers + D1 provisioning, manager join, master quota binding, and passwordless browser launch in one flow (while keeping upgrades and non-TTY/CI runs zero-prompt).
- **One-command `agy-family update [--server]` & AI-friendly invite copy (`packages/cli/bin/agy-family.mjs`)**: Added `agy-family update` (upgrades global npm package + refreshes hooks/skill, with `--server` to also upgrade the cloud board) and added a ready-to-paste AI-chat onboarding prompt alongside the terminal command in `agy-family invite`.
- **Streamlined Golden-Path READMEs & Agent Skill (`README.md`, `README.zh-CN.md`, `skills/agy-family/`)**: Focused the top of both READMEs on the single 30-second golden path for managers, members, and Agent Skill installation, folding secondary deployment options into `<details>` blocks.

## [0.6.38] - 2026-12-03

### Added & Improved
- **Standard Agent Skill for AI-guided deployment & operations (`skills/agy-family/SKILL.md`, `skills/agy-family/REFERENCE.md`)**: Added an installable Agent Skill (`npx skills add xy-tuoren/agy-family`, also bundled in the npm package) covering Cloudflare/Docker/VPS deployment, master quota binding, member invites, `/family` commands, secret-handling guardrails, and troubleshooting.
- **Upgraded built-in `/family` skill & docs (`packages/cli/src/hook.mjs`, `README.md`, `README.zh-CN.md`)**: Expanded auto-installed `~/.gemini/skills/family/SKILL.md` with manager deployment/invite/troubleshooting quick reference and documented Agent Skill installation in both READMEs.

## [0.6.37] - 2026-12-03

### Improved
- **Version badge on row 1 & device-switch identity telemetry (`packages/server-core/src/stats.mjs`, `packages/server-core/src/ui.mjs`)**: Moved the client version badge back onto the member's first row and added privacy-safe device fingerprint fields (`lastDeviceTag` `#xxxx`, `lastDeviceFirstSeenAt`, `isNewDevice`, `lastCity`, `recentDevices`) to `/api/board` so row 3 displays `[#xxxx]` + OS + optional `新设备` badge (24h on 2nd+ device) + IP/geo + registered device count (`1 台` / highlighted `N 台`) with full recent-device tooltip.

## [0.6.36] - 2026-12-03

### Improved
- **Clean 3-row member identity column (`packages/server-core/src/ui.mjs`)**: Reorganized the member table's left cell into three structured rows — (1) name, role/self & alert-only badges (removing redundant shared-pool `5h/wk` badges and bulky verified pills), (2) online status + inline green-checked verified email, and (3) dedicated device/client-version/IP sub-row without dangling `·` separators — and rebalanced column widths (`+38px` for the member column) with top-aligned expand chevrons.

## [0.6.35] - 2026-12-03

### Improved
- **Rich interactive 7-day trend chart in member detail drawer (`packages/server-core/src/stats.mjs`, `packages/server-core/src/ui.mjs`)**: Added per-day `tokens` to `daily7d` and upgraded the middle "7-day trend & devices" card with a 3-tile compact KPI summary (7d total & active days, daily avg & active-day avg, peak day), bar-top value labels, a pixel-aligned 7-day average dashed reference line, Today and weekly cycle-start (`本轮`) markers, and a zero-latency hover/click readout strip that preserves clicked selection across silent refreshes while filling the card vertically.

## [0.6.34] - 2026-12-03

### Fixed & Improved
- **Retain context-compacted Antigravity turns in local scanner (`packages/core/src/scanner.mjs`)**: Expanded step scanning from `status = 3` only to `status IN (3, 5, 6, 7)` (including Antigravity's automatic context-compacted `status = 5` steps, plus cancelled/error turns that still carry finalized usage metadata) and bumped `SCAN_CACHE_VERSION = 2` to invalidate legacy caches automatically. Eliminates false usage rollbacks during normal long conversations and stops undercounting already-compacted history.
- **Eliminate false-positive risk alerts (`packages/server-core/src/index.mjs`)**: Server still silently locks high-water `MAX()` values on every bucket drop, but now only escalates to a visible risk event / webhook on material wipes (DB deletion corroborated, single-hour drop `>= $3` & `>= 50%`, or multi-hour drop `>= $5`) with 24-hour per-hour deduplication (max 3/day per device). Replaced raw `100k` cache-inclusive token odometer triggers with real DB-deletion / `>= 50` steps & `>= 2%` thresholds.

## [0.6.33] - 2026-12-03

### Changed
- **Same-denominator quota progress display (`packages/server-core/src/ui.mjs`, `packages/server-core/src/index.mjs`)**: Replaced ambiguous `已用 403.5% / 限额 20%` (mixing personal-quota % with family-pool %) with same-denominator pool percentages (`已用 80.7% / 限额 20%`), surfacing overage clearly as `超出 4.0×` / `超额 +60.7%（达限额 4.0 倍）` across the member table, expanded member detail drawer, tooltips, and quota webhook alerts.

## [0.6.32] - 2026-12-03

### Changed
- **Eliminate legacy jargon from rendered risk cards (`packages/server-core/src/ui.mjs`)**: Directly rewrite existing database audit records containing legacy terms (`高水位` / `桶` / `DB 数`) into single-paragraph plain-language explanations on render so users never see technical jargon even for older records.

## [0.6.31] - 2026-12-03

### Changed
- **Plain-language risk & audit explanations (`packages/server-core/src/index.mjs`, `packages/server-core/src/ui.mjs`)**: Rewrote all risk/integrity alerts (`bucket.rollback`, `odometer.shrink`, `device.limit`, `quota.unattributed`) to clearly state the exact affected hour/model/delta, likely cause (e.g. IDE undo/compaction vs local chat deletion vs unsynced device), and what protection the server applied; added a unified `describeIntegrityEvent` renderer in both member details and the Admin Audit tab so existing legacy rows also display clear human-readable explanations.

## [0.6.30] - 2026-12-02

### Changed & Hardened
- **Hide admin sidebar until unlocked (`packages/server-core/src/ui.mjs`)**: The Family Manager modal now starts in a compact locked card (`is-locked`, `460px` wide) with the left sidebar completely hidden until the admin key / session is verified, and cleanly collapses back on lock/logout.
- **Persistent auth rate-limiting, atomic ticket consumption & client sync hardening (`packages/worker/migrations/0010_auth_failures.sql`, `packages/server-core/`, `packages/cli/src/client-state.mjs`, `packages/core/`)**: Persisted auth failure counters across Worker isolates, enforced atomic single-use CLI login ticket consumption, disallowed redirects on authenticated board API calls, preserved client sync checkpoints/offsets across batches and token rotations, defaulted public email & IP masking on, and hardened Docker Compose admin key requirements.

## [0.6.29] - 2026-12-02

### Changed
- **15s minimum sync interval floor (`packages/core/src/sync-interval-policy.mjs`, `packages/server-core/src/stats.mjs`, `packages/server-core/src/ui.mjs`)**: Raised `MIN_SYNC_INTERVAL_SECONDS` from `5` to `15` to match the Cloud Code quota refresh floor and protect Cloudflare D1 free-tier write quotas; `loadSettings` now also auto-clamps any legacy `< 15s` value stored in the database to `15s`.

## [0.6.28] - 2026-12-02

### Fixed
- **Reliable board auto-refresh without slow-network livelock (`packages/server-core/src/ui.mjs`)**:
  - Replaced overlapping `setInterval` polling with chained `setTimeout` scheduled after each `/api/board` request finishes, plus an in-flight guard (`boardInFlight`) so slow network / proxy responses exceeding `5s` are no longer cancelled by the next tick (`seq !== boardReqSeq`).
  - Added `cache: 'no-store'`, a `15s` `AbortController` timeout, HTTP non-OK status handling, visual dot pulse/error indicator (`#syncDot.fetching` / `.error`), immediate refresh when switching to a shorter interval, and `window.focus` wakeup alongside `visibilitychange`.

## [0.6.27] - 2026-12-02

### Changed
- **Aligned 2-row footer on Master Subscription Quota card (`packages/server-core/src/ui.mjs`)**: Structured `#kpiMasterSub` into two clean left/right aligned rows with a hairline divider — Row 1 pairs the bound account email (left) with sync status (right), and Row 2 pairs `5h重置` (left) with `周重置` (right) using `white-space: nowrap` so reset timestamps never split awkwardly across lines.

## [0.6.26] - 2026-12-02

### Changed
- **Cleaner `Claude` quota labels (`packages/server-core/src/ui.mjs`, `packages/server-core/src/index.mjs`, `packages/cli/`)**: Replaced `Claude / 3P` and `3P` pool display labels with `Claude` across the dashboard KPI card, admin quota gauges, member detail drawer, tooltips, webhook alerts, and CLI output (preserving internal bucket keys and deduplication keys).

## [0.6.25] - 2026-12-02

### Fixed & Hardened
- **Quota Sync & Cloud Code Backoff (`packages/core/src/cloud-quota.mjs`, `packages/cli/bin/agy-family.mjs`, `packages/cli/src/hook.mjs`)**:
  - Added automatic `http-429` (120s) and transient network/`5xx` (30s) backoff for Cloud Code quota refreshes (bypassed & cleared on `--refresh-quota` / `force: true`), and respected the board sync interval on `statusLine` auto-pushes (with `AGY_FAMILY_SYNC_CLAIMED=1` & `--no-probe`) and CLI background probes.
  - Updated `readLocalAntigravityCredential` to fall through to the OS keychain when `~/.gemini/jetski-standalone-oauth-token` belongs to a different account than `expectedEmailHash`, and updated `cacheIsFresh` to trust fresh `agy-family-statusline` snapshots while immediately invalidating buckets whose `resetTs` has passed.
  - Updated `agy-family sync` and `/family sync` output to show weekly subscription limit progress in `subscription` mode and cleaned up legacy `agy-family master set` hints.
- **Server Quota Upsert & Reconciliation (`packages/server-core/src/index.mjs`, `packages/server-core/src/stats.mjs`)**:
  - Guarded `UPSERT_SUBSCRIPTION_QUOTA_SQL` with `COALESCE` per pool (preserving omitted pools while letting reset-to-100% clear old timers) and `WHERE excluded.observed_at >= subscription_quotas.observed_at OR excluded.source = 'manual'`, plus clamped future clock-skewed `observedAt` to `now + 5m`.
  - Updated `reconcileQuotaBucket` so fresh equal-% confirmations from verified members win the `observedAt` tie-breaker over an idle manager row, eliminating false `stale` warnings while preserving monotonic anti-rollback.
- **Anti-Tamper Guardrails & Unattributed Consumption Detection (`packages/server-core/src/index.mjs`, `packages/server-core/src/ui.mjs`)**:
  - Locked `est_usd = MAX(usage_buckets.est_usd, excluded.est_usd)` and added `thinking_tokens` rollback detection; deduplicated repeated `bucket.rollback` / `device.limit` audit rows within 30m and changed `odometer.shrink` to fire only on fresh drops relative to `last_*` (stopping post-wipe audit flooding).
  - Included `member_devices` in the 8-device ceiling check and wired `integrity.device_limit` webhook alerts.
  - Added automatic `quota.unattributed` ghost-consumption detection whenever a shared weekly pool drops by `>= 10%` in the same cycle with zero attributed `usage_buckets` reported, writing a deduped `integrity_events` entry and firing a webhook alert listing offline / mismatched members; added labels in the Admin audit list.
- **Webhook Verification, Retry-on-Failure & Complete Quota Alerts (`packages/server-core/src/webhooks.mjs`, `packages/server-core/src/index.mjs`)**:
  - Validated HTTP 200 JSON responses for Feishu (`code`/`StatusCode`), DingTalk/WeCom (`errcode`), and Telegram (`ok: false`) so silent platform rejections surface real error messages.
  - Changed `sendDedupedAlert` to write `alert_log` only after confirmed webhook delivery (preventing transient failures from permanently suppressing alerts).
  - Added 5h rate-limit alerts (`master.quota.limited`) when Gemini or Claude/3P 5h hits `0%`, and expanded subscription quota threshold alerts to evaluate all active members whenever fresh master quota arrives (so idle members pushed over their share alert immediately).

## [0.6.24] - 2026-12-02

### Changed
- **Clearer master quota reset copy (`packages/server-core/src/ui.mjs`)**: Clarified the bottom reset time labels on the leftmost Master Subscription Quota card (`5h重置 HH:MM · 周重置 M/D HH:MM` / `5h reset HH:MM · Wk reset M/D HH:MM`).

## [0.6.23] - 2026-12-02

### Changed
- **Primary leftmost Master Subscription Quota card (`packages/server-core/src/ui.mjs`)**: Moved the `主号订阅额度` KPI card to the first (leftmost) position in the top KPI grid, rebalanced grid proportions (`1.18fr 1.28fr 0.92fr 0.92fr`) so all four cards keep single-line headers at desktop widths, and surfaced exact 5h + weekly local reset times directly in the card's footer and slot tooltips.

## [0.6.22] - 2026-12-02

### Changed
- **Centered member table metric columns (`packages/server-core/src/ui.mjs`)**: Center-aligned the last three columns of the family members table (`使用占比`, `Tokens / 轮次`, `主要模型与端`) across headers, cell content, wrapped secondary captions, and loading skeletons.

## [0.6.21] - 2026-12-02

### Changed
- **Dashboard & Admin UI alignment, centering, and zero unnecessary ellipsis (`packages/server-core/src/ui.mjs`)**:
  - Removed unnecessary `text-overflow: ellipsis` / single-line clipping across KPI subtitles (`.kpi-sub`), panel captions (`.panel-caption`), model names in both telemetry & expanded member views (`.model-name`), expanded member detail headers/KV tiles/device network lines (`.detail-col-meta`, `.detail-kv-val`, `.dev-net`), custom select triggers/options (`.cselect-label`, `.cselect-opt-text`), calendar summary (`.cal-summary`), admin device rows (`.admin-dev-row`), pricing editor items, primary model table cells, and command code blocks (`.code-block` / `.empty-code`).
  - Unified topbar control heights (`30px` for range trigger, segmented filter, and action buttons; `26px` optically centered sync pill; square `30px` theme icon button and `28px` modal close buttons) and responsive topbar wrapping (`<= 1240px`) without clipping the board title or breaking full-height desktop shell flex layout.
  - Fixed `<button class="kpi-card clickable">` flex stretching (`align-items: stretch; width: 100%`), defined previously missing `--primary-soft` and `--danger-soft` light/dark theme tokens (restoring `.mq-tier-pill`, selected dropdown option highlight, and confirm dialog icon tint), top-aligned `.row-2` / `.row-3` form labels (`align-items: start`), unified `34px` form inputs/color pickers and `32px` Notification action buttons, aligned member admin card dots with the name row, centered `.cal-day` cells and `.gate` unlock card, added `scrollbar-gutter: stable` on `.settings-body`, and prevented dangling middots or mid-word wraps in member table cells and subscription limit rows.

## [0.6.20] - 2026-12-02

### Changed
- **Top-left hero card 5h & weekly reset times (`packages/server-core/src/ui.mjs`)**: The top-left usage/quota KPI header (`#heroPacingReset`) now displays both the 5-hour and weekly quota reset countdowns together with exact local reset times (e.g. `5h 2h15m (14:30) · 周 5d14h (12/8 06:26)` or `5h 满额`), with full local date/time tooltips on hover.

## [0.6.19] - 2026-12-02

### Changed
- **Dedicated Notifications tab (`packages/server-core/src/ui.mjs`)**: Split group Webhook notification settings (platform selector, HTTPS Webhook URL, dedicated Save & Test buttons) and Recent Alerts log into a standalone `通知设置 / Notifications` sidebar tab (`pane-notify`), keeping `配额与规则` and `防篡改审计` cleanly separated.

## [0.6.18] - 2026-12-02

### Added
- **Master subscription quota-driven member limits (`quotaMode: 'subscription'`)**: When live master/reconciled weekly subscription quota is available (and no manual Credits pool is set), per-member quota progress is computed directly from real Gemini & Claude/3P weekly pool consumption within each pool's automatic reset window (`weeklyResetAt - 7d`..`now`). Total allocation stays 100% (manual per-member pins + unassigned members auto-inheriting the remainder).
- **Automatic quota reset with full history preservation**: Once Google resets a weekly pool back to 100%, every member's current-cycle limit progress automatically resets to 0% without manual reset-day configuration, while all historical `usage_buckets` remain preserved for Today / 7d / 30d / custom analytics.

### Changed
- **Simplified Quotas & Rules tab (`packages/server-core/src/ui.mjs`)**: Removed the redundant Billing Reset Day (`setResetDay`) and Monthly Plan Cost / Currency (`setPlanCost` / `setPlanCurrency`) fields while keeping the 3-Tier Dynamic Pricing editor and live pricing sync intact. Updated dashboard cards, member rows, detail views, and `/family` alerts to show real weekly pool limits and reset countdowns.

## [0.6.17] - 2026-12-02

### Changed
- **Fast subscription quota sync (`packages/core/src/cloud-quota.mjs`, `packages/cli/src/hook.mjs`, `packages/cli/bin/agy-family.mjs`)**: `syncPersonalAccountQuota` now follows the board-configured `syncIntervalSeconds` instead of a hardcoded 15-minute cooldown, so 5h / weekly subscription quota refreshes at the same pace as usage sync. `/family sync` and `/family join` force an immediate personal quota refresh and persist the board's sync interval locally; `agy-family master sync` also uses keychain + Cloud Code quota refresh before falling back to the headless CLI probe.
- **Simplified Master Subscription tab (`packages/server-core/src/ui.mjs`)**: Removed the redundant manual quota calibration form and the outdated `agy-family master bind` guide card. Kept the live 4-pool quota overview, Clear action, and a single immediate-sync command card (`agy-family sync --refresh-quota`).

## [0.6.16] - 2026-12-02

### Removed
- **OS background heartbeat daemon**: Dropped the standalone OS scheduler entirely (macOS launchd `LaunchAgent`, Linux `crontab`, Windows Task Scheduler + VBScript launcher) along with the `agy-family daemon [install|uninstall|status]` subcommand and the `--daemon` flag on `join` / `deploy` / `master bind`. Removed `installBackgroundDaemon`, `uninstallBackgroundDaemon`, `inspectBackgroundDaemon`, and `alignInstalledDaemonInterval` from `packages/cli/src/hook.mjs`.

### Changed
- Auto-sync now relies solely on the **`Stop` hook** (a throttled detached delta sync after each IDE/CLI turn) and `agy-family sync --watch`. The board-configured sync interval still throttles both. Usage and subscription quota (including the on-device keychain refresh for Desktop-IDE-only members) upload automatically while a member is active; quota is handled by the monotonic reconcile (expired windows reset to 100%) when a member goes idle, so no idle-time scheduler is needed.
- `--daemon` is now silently ignored if passed, so existing invite commands and scripts keep working. Help text, the web UI onboarding/join snippets, `scripts/install.sh`, and both READMEs updated to drop `--daemon`.

## [0.6.15] - 2026-12-02

### Added
- **Desktop-IDE-only subscription quota via OS keychain (`packages/core/src/cloud-quota.mjs`)**: Members who only ever use the Antigravity Desktop IDE — and never sign into the `agy` CLI — can now refresh and upload their own 5h/weekly subscription quota. The client reads Antigravity's existing Google credential directly from the OS keychain (`security` on macOS, `secret-tool` on Linux, Windows Credential Manager `gemini:antigravity` via PowerShell `CredReadW`), falling back to the `~/.gemini` token file when present. `readLocalAntigravityCredential` now returns `{ platform, env, readKeyring }`-aware results, and a new exported `readAntigravitySystemCredentialSecret` reads the raw secret.
- **Embedded installed-app OAuth client secret for token refresh**: `resolveOauthClient` now falls back to `ANTIGRAVITY_OAUTH_CLIENT_SECRET` (Antigravity's bundled desktop client secret, overridable via `AGY_OAUTH_CLIENT_SECRET`) so an expired access token can be refreshed on-device without the `agy` CLI being active. Tokens and the client secret never leave the machine — only quota percentages are uploaded.

### Changed
- `syncPersonalAccountQuota` reports `no-local-login` (was `no-cli-login`) when no on-device credential is found, reflecting that the keychain is now consulted too.
- README privacy sections (EN + 简体中文) updated to document on-device credential reading and the embedded refresh secret.

## [0.2.1] - 2026-11-29

### Added
- **Server-Side Monotonic High-Water Mark Lock (`packages/server-core/src/index.mjs`)**: `usage_buckets` upserts now enforce `MAX(existing, excluded)` per `(member, device, hour, source, model)` — previously reported usage can never be rolled back downward by deleting or editing local `.db` files; rollback attempts are automatically blocked, logged into `integrity_events`, flagged with a red `⚠` badge on the leaderboard, and sent as deduped Webhook alerts.
- **Zero-PII Local Odometer & DB-Shrink Detection (`packages/core/src/{scanner,sync}.mjs`, `device_odometers`)**: Clients report 3 purely numeric local counts (`dbFiles`, `allTimeSteps`, `allTimeTokens` — zero paths/filenames/prompts); significant drops on the same device trigger an `odometer.shrink` integrity audit event and Webhook alert.
- **"Ghost Online" ($0 Heartbeat) Detection in Shared Credits Reconciliation (`packages/server-core/src/stats.mjs`, `ui.mjs`)**: When shared AI Credits show an unattributed drop, both the dashboard banner and Webhook alert now list **offline members** AND **online members who reported $0 / 0 steps** during the window.
- **Proactive Scheduled Offline Alerts (`packages/worker/src/index.mjs`, `wrangler.jsonc`, `server-node/src/server.mjs`)**: Added Cloudflare Workers `scheduled()` Cron Trigger (`0 */6 * * *`, free tier), Docker/Node 6-hour background check, and on-demand `POST /api/admin/check-offline` + Manager Console button to alert automatically when any active member stays offline past `offlineAlertHours`.
- **Integrity Audit & Offline Check Console Panel (`packages/server-core/src/ui.mjs`)**: View, dismiss (`DELETE /api/admin/integrity/:id`), or clear (`POST /api/admin/integrity/clear`) anti-tamper events and trigger on-demand offline checks right inside the Manager Drawer.
- **Security & Onboarding Polish (`server-core`, `ui.mjs`, `extension.mjs`)**: Added CSP (`frame-ancestors 'none'`), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, strict same-origin `/api/admin/*` responses (no wildcard CORS), brute-force rate limiting (`429` lock after 5 failed auth attempts), per-member 8-device ceiling & hourly token sanity caps, HTTPS/anti-SSRF webhook validation, CSV formula-injection neutralization, automatic `?key=` URL scrubbing with `X-View-Key` header + Blob CSV downloads, 1-click IDE URI join handler (`vscode://agy-family.agy-family/join?d=...`), first-install IDE welcome prompt, `#me=` self-row highlight, and 3-step empty-board onboarding card.

## [0.2.0] - 2026-11-29

### Fixed
- **Real-Time SQLite WAL Scanning (`packages/core/src/wal.mjs`, `scanner.mjs`)**: Added a zero-dependency pure-JS read-only SQLite WAL frame merger so the WASM `sql.js` IDE extension immediately captures active, uncheckpointed Antigravity Desktop & CLI conversations, and included `-wal` `mtimeMs`/`size` in the local scan cache so active conversations never stall on stale cache hits.
- **Manager Console Copy Invite Button (`packages/server-core/src/ui.mjs`)**: Replaced broken inline `onclick="...JSON.stringify..."` HTML attributes with clean event delegation and added an HTTP clipboard fallback for LAN deployments.
- **Unknown Model Pricing Blind Spot (`packages/core/src/pricing.mjs`)**: Added conservative mid-tier fallback estimation (`FALLBACK_UNKNOWN_RATE`) so newly launched or unmapped model enums (e.g. `Model #1532`) never silently report `$0.00` on the leaderboard, and marked estimated rates with an `est.` pill in the UI.
- **Accurate Cap Scope Alerts (`packages/server-core/src/index.mjs`, `stats.mjs`, `packages/extension/src/extension.mjs`)**: Added missing weekly (`7d`) and cycle-warn Webhook alerts, and separated daily / weekly / cycle toast dedupe keys and localized messages in the IDE extension.
- **HTTP Status Semantics (`packages/server-core/src/index.mjs`)**: Distinguished `400`/`413` client validation errors from unexpected `500` server errors.

### Added
- **Delta Sync + D1/SQLite Batching + Isolate Migration Cache (`packages/core/src/sync.mjs`, `packages/worker/src/index.mjs`, `packages/server-node/src/db-sqlite.mjs`)**: Clients now upload only changed hourly buckets during background heartbeats (with `--full` / IDE `Force Full Re-Sync`), Workers cache schema initialization per isolate instead of running 8 DDL queries on every request, and upserts execute in batched transactions with conditional `DO UPDATE` — cutting Cloudflare D1 writes by **98%+**.
- **Interactive Member Drill-Down & CSV Settlement Export (`GET /api/board/member/:id`, `GET /api/board/export.csv`)**: Click any member row on the leaderboard to inspect daily/weekly/cycle cap bars, 7-day trend, IDE vs CLI split, and model breakdown; export UTF-8 BOM CSV reports for fair-use monthly settlement in 1 click.
- **Complete Manager Console (`packages/server-core/src/ui.mjs`)**: Inline member editing (name, color, per-member caps), member pause/resume toggle, full settings editor (`boardViewKey`, timezone, `creditsPerUsd`, `webhookType`), credits snapshot history with typo delete (`DELETE /api/admin/credits/:id`), recent alert log viewer, and 1-click Console Lock.
- **View Key Auto-Carry & 30-Second Member Onboarding Modal (`packages/core/src/invite.mjs`, `ui.mjs`, `extension.mjs`, `cli`)**: Optional `boardViewKey` is now embedded directly inside newly created/rotated `agyfam://` invite codes so members open protected boards without a second password, plus a built-in "How to Join / 如何上车" modal on the dashboard.
- **Bilingual IDE Extension with Visible Offline State (`packages/extension/src/extension.mjs`)**: Auto-follows IDE language (`zh` / `en`), prefers native `node:sqlite` when available with automatic WAL-aware `sql.js` fallback, and visibly flags sync failures in the status bar (`$(cloud-offline)`) instead of failing silently.
- **Automated `.vsix` GitHub Release Workflow (`.github/workflows/release.yml`)**: Pushing a `v*` tag runs full tests, packages the cross-platform `.vsix`, and attaches it automatically to the GitHub Release.

## [0.1.0] - 2026-11-29

### Added
- Initial release of `agy-family`: zero-privacy read-only SQLite/protobuf usage scanner, Antigravity Desktop IDE `.vsix` extension (`sql.js`), lightweight CLI, Cloudflare Workers + D1 deployment (including 1-click Deploy to Cloudflare button), multi-arch GHCR Docker image + 1-line deploy script, transparent zh/en dark/light dashboard, multi-platform Webhooks, and shared AI Credits reconciliation.
