# gastownhall-discord-bot

Cloudflare Worker that powers the Gas Town Hall Discord role automation.

**Setup runbook:** [`../docs/discord-roles.md`](../docs/discord-roles.md) — start
there. This README only covers day-to-day dev.

**Architecture & decisions:**
[`../plans/discord-role-automation.md`](../plans/discord-role-automation.md).

## Layout

```
discord-bot/
├── wrangler.toml             Worker config (KV binding, cron trigger)
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts              HTTP fetch + scheduled handlers
│   └── roles.ts              GitHub API queries (cached in KV)
└── scripts/
    └── register-commands.js  one-shot to register /verify and /sync
```

## Local dev

```bash
npm install
wrangler login

# First time only:
wrangler kv namespace create VERIFIED_USERS
# Copy the printed id into wrangler.toml

# Set secrets (interactive prompt for each):
wrangler secret put DISCORD_PUBLIC_KEY
wrangler secret put DISCORD_BOT_TOKEN
wrangler secret put DISCORD_APPLICATION_ID
wrangler secret put DISCORD_GUILD_ID
wrangler secret put GITHUB_CLIENT_ID
wrangler secret put GITHUB_PAT
wrangler secret put ROLE_CONTRIBUTOR
wrangler secret put ROLE_ORG_MEMBER
wrangler secret put ROLE_MAINTAINER  # optional

npm run deploy
npm run tail   # watch live logs
```

To register slash commands (one-time, or whenever you change them):

```bash
DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... npm run register
```

## How requests flow

```
Discord                Cloudflare Worker             GitHub
   │                          │                         │
   │── /verify (signed) ─────▶│                         │
   │◀── deferred ack ─────────│                         │
   │                          │── POST device/code ────▶│
   │                          │◀── user_code, etc. ─────│
   │◀── followup: "use code" ─│                         │
   │                          │── poll access_token ───▶│
   │                          │◀── token (when ready) ──│
   │                          │── GET /user ───────────▶│
   │                          │◀── github_login ────────│
   │                          │ (KV write)              │
   │                          │── GET /orgs/.../members │
   │                          │── GET /repos/.../pulls  │
   │                          │ (compute role set)      │
   │◀── PUT member roles ─────│                         │
   │◀── followup: "done" ─────│                         │
```

The scheduled handler (`crons = ["0 */6 * * *"]`) walks every `discord:*` key in
KV and re-applies role assignments against fresh GitHub state. Org/PR queries are
cached in KV under `cache:*` keys with a 6-hour TTL so the cron doesn't hammer
GitHub.
