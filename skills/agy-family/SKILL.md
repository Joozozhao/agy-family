---
name: agy-family
description: Deploy, manage, join, inspect, and troubleshoot agy-family — a usage dashboard and quota manager for Google One / Antigravity family groups (Cloudflare Workers + D1, Docker, or Node SQLite). Use when the user asks to deploy or upgrade agy-family, host a family usage board, invite or remove family members, join via agyfam://join, bind master subscription quota, check or sync Antigravity usage, run /family commands, or diagnose sync, account mismatch, token, or risk alerts.
---

# agy-family Operations Guide

## Prerequisites & Security Rules

- **Runtime**: Node.js `>= 22.13.0` (`node -v`). If `agy-family` is missing, install globally: `npm i -g agy-family`.
- **Never expose secrets**: Never print or log `AGY_FAMILY_ADMIN_KEY`, `host.json` / `hosts.json` `adminKey`, `client.json` bearer tokens, `agyfam://join?...` invite URIs from other users, or local Google OAuth / keychain tokens.
- **Privacy** — Account checks can read identity information from local credential storage. The board receives usage, quota, device and verification metadata. Keep Google credentials, prompts, replies, file paths and code off the board.
- **Quota checks** — The client can invoke the official `agy` CLI to refresh balances. Use `agy-family sync --no-probe` to skip live checks for a single sync.

## Quick Start by Role

### 1. Family Manager: Deploy & Invite (Cloudflare Free Tier, No `git clone`)

1. Ensure Node.js `>= 22.13.0` (`node -v`) and Cloudflare Wrangler login (`npx -y wrangler@4 whoami`; if unauthenticated, ask the user to sign in via `npx -y wrangler@4 login`).
2. Install CLI and run deploy:
   - **When running as an AI agent (non-interactive shell)**: ask the user for their display name and family manager Gmail (or check detected accounts first), then pass `--yes --self --member "<OwnerName>" --email "<owner@gmail.com>"` so deployment never blocks on an interactive `↑/↓` prompt:
     ```sh
     npm i -g agy-family
     agy-family deploy --yes --self --member "<OwnerName>" --email "<owner@gmail.com>"
     ```
   - **When the user runs it directly in their terminal**: `agy-family deploy` launches an interactive `↑/↓` wizard listing local Antigravity emails and completes Cloudflare Workers + D1 provisioning, manager setup, live master quota binding, and passwordless browser launch automatically.
3. Generate a member invite (prints both an AI-chat paste prompt for non-technical members and a terminal one-liner; optional `--quota <pct>`):
   ```sh
   agy-family invite "<MemberName>" --email "<member@gmail.com>" --quota 20
   ```
3. Re-open the board passwordlessly or re-bind master account anytime (`↑/↓` picker supported):
   ```sh
   agy-family open
   agy-family master bind
   ```

For browser 1-click Cloudflare deploy, Docker, VPS `serve`, or multi-group hosting, see [REFERENCE.md](REFERENCE.md).

### 2. Family Member: Join & Sync (Covers Both Antigravity IDE & `agy` CLI)

1. Install and join with the invite URI provided by the family manager:
   ```sh
   npm i -g agy-family
   agy-family join "agyfam://join?d=..."
   ```
   (macOS/Linux one-liner without pre-installing: `curl -fsSL https://raw.githubusercontent.com/xy-tuoren/agy-family/main/scripts/install.sh | bash -s -- "agyfam://join?d=..."`)
2. Verify status or open the web board passwordlessly:
   ```sh
   agy-family status --period 7d
   agy-family open
   ```
3. Inside Antigravity App (2.0), IDE, or `agy` CLI chat, `/family` is auto-registered as a built-in zero-token slash command (`~/.gemini/config/skills/family/SKILL.md` + `PreInvocation` hook in `~/.gemini/config/hooks.json`; run `agy-family hook on` anytime to enable/refresh):
   `/family`, `/family 7d`, `/family cycle`, `/family 30d`, `/family ls`, `/family open`, `/family sync`, `/family audit`, `/family join`, `/family leave`, `/family help`.
   Natural-language follow-ups (e.g. `/family invite Alice` or `/family why did usage spike?`) automatically pass through to the AI agent with this skill loaded.

## Common Operations

- **Upgrade client (member)**: `agy-family update`
- **Upgrade client + cloud board (manager)**: `agy-family update --server`
- **Review sync data** — Use `agy-family audit` to inspect the last saved member payload or `agy-family sync --dry-run` to preview a sync.
- **Force full resync & quota refresh**: `agy-family sync --full --refresh-quota`
- **List hosted & joined groups / inspect host**: `agy-family ls` · `agy-family host show` (`adminKey` redacted by default; never pass `--reveal-key` in AI chat logs)
- **Remove local integration & credentials**: `agy-family uninstall` (preserves saved host admin keys unless `--purge-hosts` is explicitly passed)

## Quick Troubleshooting

| Symptom | Likely Cause | Action |
| :--- | :--- | :--- |
| `Invalid or revoked member token` | Manager rotated invite token | Ask manager for fresh invite and re-run `agy-family join "..."` |
| Admin browser session asks to re-unlock | `AGY_FAMILY_ADMIN_KEY` rotated or board upgraded to `>= v0.6.40` (key-bound `HttpOnly` sessions) | Run `agy-family open` to issue a fresh bound admin session cookie |
| `非家庭组号 · 免计` (`mismatch`) | Active Google account differs from bound family email | Expected isolation — usage on personal/work account is excluded (and personal email hash is never sent); switch back to family email to resume |
| Outdated client badge (`旧版`) or HTTP `426` (`CLIENT_VERSION_TOO_OLD`) | Older CLI or below admin minimum version gate | Run `agy-family update` |
| Historical usage rose after a Desktop, IDE or CLI fork | Older scans counted copied turns repeatedly | Upgrade the board first, then the member client. Keep all original databases and run `agy-family sync --full --no-probe` on that device. See [fork recovery](REFERENCE.md#native-fork-recovery). |
| `session.wipe` or `掉额重合` in Audit | Individual active conversation deleted/shrank or repeated overlap with unattributed quota drops | Inspect Admin Console → Integrity Audit (`实时对账与责任人排查`) and verify member sync / active account |
| Stale 5h/weekly quota | A device is offline, the account differs or quota access failed | Inspect `agy-family master status`. If the user requests a fresh reading, run `agy-family sync --refresh-quota` once |
| Keep checking family quota while using a personal account | The regular IDE or CLI login changes | The user can run `agy-family login` once with the bound email. Check `agy-family login --status` and use `agy-family logout` to remove the local quota sign-in. Keep `quota-profiles/` private |

For detailed CLI flags, Docker/VPS setups, multi-group host commands, quota math, and deep diagnostics, see [REFERENCE.md](REFERENCE.md).
