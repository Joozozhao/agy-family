# agy-family Reference Manual

Detailed command reference, deployment alternatives, multi-group management, quota synchronization model, and troubleshooting decision tree for AI agents operating `agy-family`.

## 1. Complete CLI Command Reference

### Overview & Passwordless Access
- `agy-family ls [--offline] [--json]` — List all hosted and joined family groups, URLs, bound accounts, members, and hook status.
- `agy-family login` — Optional separate Google authorization for quota on this device, managed by the official `agy` 1.5.28+ with isolated storage. Choose the bound email once to keep checking its quota while the regular IDE or CLI uses another account. This leaves board bindings and usage attribution unchanged.
- `agy-family login --status` — Check the saved accounts by masked email. Reauthorize locally if a sign-in expires. A regular IDE or CLI login alone does not create this independent authorization.
- `agy-family logout [--email <address>|--all]` — Delete local quota sign-ins. The regular IDE and CLI stay signed in. Removing local files does not revoke the Google grant.
- `agy-family open [group] [--joined] [--link] [--readonly] [--ttl 60]` — Open a board via a one-time CLI login ticket (sets a 7-day `HttpOnly` cookie; `--link` prints a 5-minute single-use URL for mobile).

### Member Commands
- `agy-family join <agyfam://join?...> [--no-hook]` — Verify invite, store credentials in `~/.config/agy-family/client.json`, run initial sync, and register `/family` skill + `PreInvocation` / `Stop` hooks in `~/.gemini/config/hooks.json`.
- `agy-family sync [--dry-run] [--watch] [--full] [--refresh-quota] [--no-probe] [--quiet]` — Scan local usage and upload deltas with matching cached quota. Use `--refresh-quota` for one live check. `--no-probe` skips live checks and pending admin requests.
- `agy-family status [--period today|7d|cycle|30d] [--group <name|index>] [--url <url>] [--view-key <key>]` — Print family leaderboard and personal quota progress in terminal.
- `agy-family audit` — Inspect the last saved member sync payload (`~/.config/agy-family/last-payload.json`).
- `agy-family pricing [sync]` — Inspect or refresh the 3-tier pricing table (`customPricing` > live `models.dev` / `litellm` cache > built-in rates).
- `agy-family hook [on|off|status]` — Enable, disable, or inspect the built-in `/family` slash command (`~/.gemini/config/skills/family/SKILL.md`) and Antigravity `PreInvocation` / `Stop` hooks (`~/.gemini/config/hooks.json`).
- `agy-family update [--server] [--no-hook]` — Upgrade `agy-family` globally via npm. Enabled hooks and the `/family` skill are refreshed unless you pass `--no-hook`. Add `--server` to redeploy the active Cloudflare board.
- `agy-family leave` — Disconnect this device and delete the local member token and member sync caches.
- `agy-family uninstall [--purge-hosts]` — Remove hooks, `/family` skill, and local member credentials cleanly (preserves saved hosted-board `host.json`/`hosts.json` admin keys unless `--purge-hosts` is passed).

### Manager / Hosting Commands
- `agy-family deploy [--name agy-family] [--title "..."] [--admin-key <key>] [--rotate-key] [--self|--no-self] [--member <name>] [--email <gmail>] [--wizard|--no-wizard] [--no-master] [--open|--no-open]` — Interactive first-time `↑/↓` wizard or one-command idempotent upgrade on Cloudflare Workers + D1 (stages worker bundle internally in `0700` temp dir, runs D1 migrations, sets secrets, syncs live pricing).
- `agy-family host [show|ls|use <group>|link|unlink [group]] [--reveal-key]` — Manage multiple hosted family boards on one machine (`adminKey` is redacted by default in `show`, `ls --json`, and routine deploy upgrades; `--reveal-key` explicitly prints it — never run `--reveal-key` inside AI chats).
  - Link an existing browser-deployed or Docker board:
    `agy-family host link --url https://<your-board> --admin-key <adm_key> [--name <alias>] [--force]` (omitting `--name` auto-disambiguates colliding hostname prefixes; reusing `--name` or `workerName` for a different URL requires `--force`; binding two aliases to the same URL is rejected).
  - `agy-family host unlink [--group <group>|<group>]` removes that board's master binding and per-host runtime throttle directory while preserving `quota-profiles/` still referenced by other bindings or memberships (unknown flags are rejected).
- `agy-family master [bind|sync|set|status|unlink] [--group <group>|--url <url>|--all] [--email <gmail>] [--force] [--no-hook] [--no-probe]` — Bind the manager per hosted board, chain a passive `statusLine` tap, inspect status or sync Gemini and Claude quota. `--url` must be a valid base URL without credentials, query string, or fragment; passing conflicting or mutually exclusive target options (`--group`/`--host`, `--url`, `--legacy`, `--all`) or unrecognized positional arguments is rejected before any side effect. Replacing an existing board's master (including a single-host implicit v1 binding) or moving across boards (`--force`) captures host and binding snapshots before `overview`, re-checks them before upload and before commit, and requires target acceptance evidence (a confirmed matching board manager from `overview`, or a successful quota upload); on success, displaced unreferenced `quota-profiles/` and `quota-cache.json` slots are cleaned up; otherwise existing bindings, authorizations, and pending refresh state remain unchanged (an HTTP request already sent on the wire cannot be recalled). Manual `master sync` defaults to the active explicitly bound board only (pass `--group` or `--all` for others; repeated `--url` runs sequentially in one pass). `master unlink` requires `--group`, `--url`, `--legacy` (or positional `legacy`), or `--all` when multiple bindings exist or when the sole binding is ambiguous or does not belong to the active host.
- `agy-family invite <name> --add-device [--label <label>]` — Issue another reusable credential, preserving all existing tokens. The limit is 16 additional credentials per member.
- `agy-family invite <name> [--group <group>] [--email <gmail>] [--quota <pct>] [--quota-gemini <pct>] [--quota-claude <pct>] [--role member|manager]` — Create a member slot (max 6 active members: 1 manager + up to 5 members) and print a ready-to-paste join command. `--quota-gemini` / `--quota-claude` optionally override the share for one subscription weekly pool (omitted = inherit `--quota`, `0` = no share in that pool).
- `agy-family serve [--port 8787] [--db path] [--admin-key <key>] [--title "..."]` — Run the zero-dependency Node.js built-in SQLite server locally or on a VPS.

## 2. Alternative Deployment Options

### Option A: 1-Click Browser Deploy to Cloudflare Workers + D1
1. Direct the user to:
   `https://deploy.workers.cloudflare.com/?url=https://github.com/xy-tuoren/agy-family`
2. Cloudflare forks the repo, provisions a free D1 database, prompts for `AGY_FAMILY_ADMIN_KEY`, and deploys (schema initializes automatically on first request).
3. Optional: link the deployed URL locally with `agy-family host link --url <url> --admin-key <key>` so the manager can run `agy-family invite`, `agy-family open`, and `agy-family deploy` from CLI.

### Option B: Docker / VPS Self-Hosting (Prebuilt Multi-Arch GHCR Image)
One-line installer (generates strong random `AGY_FAMILY_ADMIN_KEY`, writes `~/agy-family/.env` atomically under `umask 077` / `0600`, binds `127.0.0.1:8787` by default with `cap_drop: ALL` and `no-new-privileges`, pulls `ghcr.io/xy-tuoren/agy-family:latest`, verifies `/health`):
```sh
curl -fsSL https://raw.githubusercontent.com/xy-tuoren/agy-family/main/scripts/docker-deploy.sh | bash
```
- Behind a reverse proxy (Caddy/Nginx/Cloudflare Tunnel), set `TRUST_PROXY=1` (or `TRUST_PROXY=cloudflare`) in `.env` so `server-node` trusts forwarded IP/proto headers (ignored by default to prevent IP spoofing). Set `BIND_HOST=0.0.0.0` only when exposing port `8787` directly.
- For tarball installs without npm, `scripts/install.sh` enforces HTTPS TLS 1.2+, resolves the latest release tag by default, and supports `AGY_FAMILY_VERSION=v0.6.40` and `AGY_FAMILY_SHA256=<hex>`.

Or direct `docker run`:
```sh
export AGY_FAMILY_ADMIN_KEY="$(openssl rand -hex 32)"
docker run -d --name agy-family --restart unless-stopped \
  --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8787:8787 \
  -e AGY_FAMILY_ADMIN_KEY \
  -e BOARD_TITLE="Antigravity Family Board" \
  -v agy_family_data:/data \
  ghcr.io/xy-tuoren/agy-family:latest
```

### Option C: Local Quick Run
```sh
agy-family serve --port 8787
# Or inside a cloned repo:
HOST=127.0.0.1 npm run serve
```

## 3. Architecture, Quota Math & Sync Mechanics

- **Shared Weekly Pool Attribution**: Google One AI Pro / AI Ultra family members share the same weekly Gemini and Claude (`3p`) reset windows. The server reconciles master and verified member quota observations monotonically (`reconcileFamilySubscriptionQuota`), computes total pool consumed (`100% - weeklyRemainingPct`), and splits it across members using the model-weighted costs since the weekly start or a later verified or manual reset. Mid-hour resets subtract previously observed counters when available.
- **Same-Denominator Member Progress**: Board and alerts express progress as `已用 X% / 限额 Y%` (both percentages of the shared family pool), showing multiples (`超出 4.0×`) when over limit instead of ambiguous `>100%` percentages.
- **Step scanning** reads `steps WHERE step_type IN (15, 23) AND status IN (3, 5, 6, 7) AND metadata IS NOT NULL` in read-only mode. Including `status = 5` retains turns archived by Antigravity automatic context compaction so long sessions stay strictly monotonic without undercounting or false rollback alarms.
- **Account isolation** — The client compares account email hashes separately for Desktop, IDE and CLI. With a family email binding, the local `account-ledger.json` records personal usage as excluded. In mixed sessions, a later sign-in alone cannot establish who generated previously unidentified usage. Check account matches with `agy-family doctor --offline`.
- **Sync Interval Policy**: Board managers configure one shared interval (`15`–`3600` seconds, default `180s`). Clients automatically adopt the board's interval from each `POST /api/sync` response.
- **Device Identity Telemetry**: Each machine persists an anonymous ID in `~/.config/agy-family/device-id`. Public board endpoints (`/api/board` and `/api/board/member/:id`) expose only a privacy-safe 4-char suffix (`#xxxx`), platform, IP/geo (masked by default unless manager enables full display), registered device count, and a 24h `新设备` badge when a member switches to a 2nd+ device (full `deviceId` is admin-only).
- **Security Hardening (`>= v0.6.40`)**:
  - Admin web sessions use `HttpOnly`, `SameSite=Lax`, `Secure` (HTTPS + HSTS) cookies bound to `sha256(AGY_FAMILY_ADMIN_KEY)` (rotating the admin key immediately revokes active admin cookies; cookies cannot self-renew; dashboard never stores `AGY_FAMILY_ADMIN_KEY` in `sessionStorage`).
  - Failed auth attempts are rate-limited across admin, `/api/auth/me`, `/api/auth/ticket`, `/auth/enter`, and `/api/sync`.
  - Webhooks reject non-HTTPS, embedded credentials, non-443 ports, redirects, and numeric IPv4/IPv6 private/link-local/CGNAT/NAT64/IPv4-mapped/metadata targets, with an 8 KB response cap.
  - Client `requestWebLoginTicket` validates ticket format & same-origin `http(s)://` URLs; Windows hooks/browser launchers avoid `cmd /c start` and bare `node` CWD hijacking; `master.json` never leaks across unrelated boards or exposes plaintext emails; mismatched accounts transmit an opaque non-PII sentinel hash rather than the user's personal email hash; Cloud Code URL overrides are restricted to `https://*.googleapis.com`.

### Native fork recovery

Desktop App, standalone IDE and CLI reconcile shared steps separately before account filtering. The client matches metadata digests across databases and retains repeated occurrences inside one database. Only numeric copy counts enter the correction report.

1. Update the board first. Apply `0020_native_fork_dedup.sql` for D1. Node.js upgrades its SQLite schema automatically.
2. Keep the device identity, membership, original conversations and local sync state. Update the affected client and run `agy-family sync --full --no-probe` with the family account active. By default this covers 31 days. For a longer history, set `--days N` on the first corrected sync.
3. Verify step counts and reference costs on the board. If an older board already acknowledged a corrected scan, the upgraded board can request the affected hours again on the next sync. Historical audit events are retained.

The board accepts one correction per device with sufficient copy counts, a complete scan, no decrease in the conversation file count and no recorded client downgrade. Unrelated hours and later syncs retain the ordinary high-water protection.

## 4. Troubleshooting Decision Tree

1. **Member shows `离线` or data is stale**:
   - Check Node version (`node -v`, must be `>= 22.13.0`) and CLI version (`agy-family --version`).
   - Run `agy-family sync --refresh-quota` and inspect stderr/output.
   - Check `~/.config/agy-family/last-result.json` and `sync-schedule.json` (do **not** print `client.json` tokens).
   - Verify hooks are installed: `agy-family hook status`. If missing, run `agy-family hook on`.
2. **`Error: Invalid or revoked member token.`**:
   - The manager rotated the member's token or recreated the slot. Obtain a fresh `agyfam://join?...` URI and re-run `agy-family join "..."`. Re-joining the same member preserves local exclusion offsets.
3. **Member shows `非家庭组号 · 免计` (`mismatch`)**:
   - Verify which account is active in Antigravity Desktop IDE / `agy` CLI (`agy-family ls`).
   - If the user intentionally switched to a personal/Ultra account, no action is needed — isolation is working properly.
   - If the bound email on the board is wrong, update it in Admin Console → Members.
4. **Quota shows `5h 100%` unexpectedly or weekly % lags**:
   - Expired 5h windows auto-reset visually to `100%` once `resetAt <= now` until the next client sync.
   - Inspect `agy-family master status`. The client checks `~/.gemini/bin` for an IDE-managed `agy`. Set `AGY_BIN` to the absolute path of the official binary if needed. Use `agy` 1.5.28+ for account checks around `agy usage --json`.
   - If the user wants to keep their personal session, have them run `agy-family login` on the linked device and choose the family account. Automatic checks run after a turn when quota needs updating. `sync --watch` does not poll Google.
   - On a linked device, run `agy-family sync --refresh-quota` for a requested refresh. A denied or empty result leaves previous timestamps intact. For `#3501`, verify the plan in Antigravity. A verified member can contribute missing readings. Avoid scheduling usage requests or reading token files.
   - The four windows have independent timestamps. Readings older than two hours and unverified readings cannot trigger automatic quota locks. A dashboard request expires after 10 minutes if the manager device stays offline.
5. **Risk / integrity alert appears on board**:
   - Expand the member row or open Admin Console → Notifications/Audit for the plain-language explanation.
   - Server always protects historical usage with monotonic `MAX()`. Alerts trigger only on material wipes (corroborated DB deletion, single-hour drop `>= 50%` & `>= $3`, multi-hour drop `>= $5`, or significant unattributed shared-pool drops).
   - If triggered by an old client during context compaction, upgrade that client (`agy-family update`) and optionally clear historical noise in Admin Console → Audit (`清空记录`).
6. **Admin console asks to log in again after key rotation or `v0.6.40` upgrade**:
   - Admin `HttpOnly` sessions are cryptographically bound to `sha256(AGY_FAMILY_ADMIN_KEY)`. Run `agy-family open` (or re-enter `AGY_FAMILY_ADMIN_KEY` in Admin Console) to mint a new bound session cookie.

## 5. Local Files & Config Paths (Read Safely)

All local state lives in `~/.config/agy-family/`:
- `client.json` (**SECRET** — contains member bearer token; never print raw file)
- `host.json` / `hosts.json` (**SECRET** — contains `adminKey`; never print raw file)
- `master.json` — per-board master email hash bindings (v2 `bindings[]` with active-host-only top-level mirror, omitted when active host is unbound; saved locally with mode `0600`; stores plaintext `emailAddress` only when available locally from `--email`, `deploy --self`, interactive selection, board manager, or local sign-in; never stores OAuth tokens or uploads plaintext email)
- `hosts/<slug>_<8hex>/` — per-host non-secret auto-sync and `statusLine` throttle state (`sync-schedule.json`, `last-master-push.json`); cleaned by `host unlink` and `uninstall`
- `quota-profiles/` — private OAuth sessions managed by the official agy. Never print, copy or upload this directory. Use `agy-family login --status` for diagnostics.
- `device-id` — anonymous per-machine ID
- `last-payload.json` — last uploaded privacy-safe JSON payload (safe to inspect via `agy-family audit`)
- `last-result.json` — last server sync acknowledgement
- `quota-cache.json` — cached per-account 5h/weekly quota, reset timestamps, observation times and sources
- `sync-schedule.json` — last auto-sync timestamp & server-pushed interval
- `account-ledger.json` — per-bucket exclusion offsets for non-family account isolation
- `scan-cache.json` — SQLite scan cache (versioned; safe to delete to force clean rescan)
