# Discord Role Automation — Decisions

This is the architectural log for the Discord role-automation system. The setup
runbook is in [`../docs/discord-roles.md`](../docs/discord-roles.md); the source is in
[`../discord-bot/`](../discord-bot/). This file records *why* the system looks the way
it does.

## Goal

Automate the role-assignment work described in the
[ecosystem plan §1.2](./gastownhall-ecosystem-plan.md) (lines 151–164), specifically
the roles that have a clean, mechanical signal in GitHub:

- `@Contributor` — anyone with a merged PR to a `gastownhall/*` repo
- `@GasTownHall-Team` — anyone in the `gastownhall` GitHub org
- `@Maintainer` — anyone in a `gastownhall/*-admin` GitHub team

`@Stage-7+`, `@Helper`, `@Content-Creator`, and `@Admin` stay manually assigned —
they're judgment calls, not facts.

## Architecture (v1, what's shipping now)

A single Cloudflare Worker (`discord-bot/`) handles three things:

1. **`/verify` slash command** — runs GitHub OAuth Device Flow. User gets a code,
   pastes it at https://github.com/login/device, the Worker polls for completion,
   then writes `discord_id → github_login` into Workers KV and assigns roles.
2. **`/sync` slash command** — re-runs the role assignment for an already-verified
   user against current GitHub state.
3. **Scheduled cron (every 6h)** — re-syncs all verified users so newly-merged PRs
   grant `@Contributor` automatically without anyone running `/sync`.

State lives in Cloudflare Workers KV:
- `discord:<discord_id>` → `{github_login, verified_at}`
- `github:<lowercase_login>` → `discord_id` (reverse lookup)
- `pending:<discord_id>` → in-flight Device Flow state (TTL = code expiry)
- `cache:org_members` / `cache:contributors` / `cache:admins` (TTL = 6h)

## Decisions

### Why a Discord bot, not a wasteland feature

The Sourcegraph deepsearch (2026-05-11) showed that wasteland's `/api/scoreboard/detail`
already exposes everything needed for *wasteland-reputation-based* roles
(`trust_tier`, `badges`). But the immediate need is org/repo-level identity
(`Contributor`, `Maintainer`, `Team`), which is GitHub-native and unrelated to
wasteland gameplay.

Putting Discord ops inside wasteland would couple bot deploys to wasteland's release
cycle for no reason. Putting it in the `community` repo keeps Discord concerns
where they belong.

When wasteland-reputation roles become a priority (`@Newcomer`, `@TrustedRig`, etc.),
the bot can call `/api/scoreboard/detail` from the same Worker — no architectural
change. That's a v3 item, not v1.

### Why a Cloudflare Worker, not GitHub Actions

Earlier iteration of this proposal used a GitHub Actions cron that pattern-matched
Discord usernames against GitHub logins. The problem: in a dev community, only
~30–50% of people set their Discord username to match their GitHub handle, so the
cron silently mis-tags or misses the rest. Verified linking is the only honest path.

Once you need verified linking, you need an interactive command, which means
either a persistent bot host (Railway/Fly) or HTTP interactions on a serverless
platform. Cloudflare Workers is the latter — free tier, no host to manage, KV
included for state.

### Why GitHub Device Flow, not OAuth web flow or self-attest

Three options were considered:

1. **GitHub Device Flow** *(picked)*. User runs `/verify`, gets a code, pastes it
   at https://github.com/login/device. No web callback to host, no profile-bio
   editing. Same flow that `gh` and most CLIs use, so the UX is familiar.
2. **OAuth web flow with `connections` scope.** Reads the GitHub account a user
   already linked in Discord settings. Zero friction *if linked*, but adoption is
   maybe 30–50% in a dev server, and you still need a web callback. Same effort as
   Device Flow plus a fallback for the unlinked majority. Not worth it standalone.
3. **Self-attest with a published nonce** — user posts a code in their GitHub
   profile bio or a gist, bot fetches and verifies. Works without a GitHub OAuth
   app, but the copy-paste-into-bio step feels weird and breaks for users who keep
   their profile minimal.

### Why a separate PAT for org queries

Device Flow gets a user-scoped token that proves ownership of a GitHub login. It
does *not* have permission to list org members or pull request authors across the
org. Those queries use a fine-grained PAT scoped to `gastownhall` with read-only
Members + Pull-requests permission. Two tokens, two purposes — keeps the OAuth
app's requested scopes minimal (`read:user` only) so users see a low-trust prompt.

### Why poll for only ~25 seconds, then ask the user to re-run

Workers' `ctx.waitUntil()` reliably runs for ~30 seconds. Most users authorize
within that window. For the slow case, `/verify` checks KV for an existing pending
device code on each run — so re-running `/verify` resumes polling instead of
restarting the flow. The user_code stays valid for 15 minutes per Device Flow spec.

The cleaner alternative (Durable Object alarms polling for a full 15 minutes
without user re-engagement) is a v2 item if real users complain.

## v2 — when v1 starts feeling thin

- **Durable Object alarms** for Device Flow polling, removing the ~25s window.
- **`/whois @user`** for moderators — look up the GitHub login behind a Discord
  member.
- **Audit channel posting** — bot posts to a `#bot-log` channel each time it
  assigns or revokes a role, so the role state is auditable.
- **`/unverify`** to let a user disconnect their accounts and have the bot's roles
  removed.

## v3 — wasteland-reputation roles

When wasteland reputation matters socially:

- New roles: `@Outsider`, `@Newcomer`, `@TrustedRig`, `@MaintainerRig` (mapping the
  `trust_tier` ladder from `internal/commons/scoreboard.go`).
- The Worker calls `https://wasteland.gastownhall.ai/api/scoreboard/detail` and
  joins on `github_login → rig_handle` via the existing wasteland
  `githubcache.Entry` mapping (no wasteland code change needed — just one new
  read-only endpoint exposing `rig_handle` for a `github_login`).
- Badge-based roles (`@Pioneer`, etc.) drop in for free since `BadgeDetail` is
  already in the public scoreboard payload.

## Out of scope

- Anything that requires a persistent bot process (voice, message moderation,
  AI replies). HTTP interactions only.
- Storing PII beyond `discord_id ↔ github_login`.
- Removing or modifying roles the bot doesn't own.
