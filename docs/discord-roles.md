# Discord Roles Setup

This is the setup runbook for the Gas Town Hall Discord role-automation system. The
system lets a Discord member link their GitHub account via a `/verify` slash command
and automatically assigns Discord roles based on their activity in the `gastownhall`
GitHub org.

The bot runs as a single Cloudflare Worker (free tier is sufficient). There is no
persistent host, no database, no web app to operate.

Source code lives in [`../discord-bot/`](../discord-bot/). Architectural decisions and
the v2/v3 roadmap are in [`../plans/discord-role-automation.md`](../plans/discord-role-automation.md).

## What the bot assigns

| Discord role        | Criterion                                                |
| ------------------- | -------------------------------------------------------- |
| `@Contributor`      | Author of >= 1 merged PR to any `gastownhall/*` repo     |
| `@GasTownHall-Team` | Member of the `gastownhall` GitHub organization          |
| `@Maintainer`       | Member of any `gastownhall/*-admin` GitHub team          |

`@Stage-7+`, `@Helper`, `@Content-Creator`, and `@Admin` from the ecosystem plan stay
manually assigned — those don't have a clean GitHub signal.

## Prerequisites

- Admin access to the Discord server
- Admin access to the `gastownhall` GitHub org
- A Cloudflare account (free tier is fine)
- Local install of `node` >= 20 and the `wrangler` CLI (`npm install -g wrangler`)

## Step 1 — Create the Discord application

1. Go to https://discord.com/developers/applications and click **New Application**.
2. Name it "Gas Town Hall Bot".
3. From **General Information**, copy the **Application ID** and **Public Key**.
4. From **Bot**, click **Reset Token** and copy it (only shown once).
5. Leave all **Privileged Gateway Intents** off — the bot is HTTP-interactions only.
6. Under **OAuth2 → URL Generator**:
   - Scopes: `bot`, `applications.commands`
   - Bot Permissions: `Manage Roles`
   - Open the generated URL and add the bot to the Gas Town Hall server.

## Step 2 — Get the Discord guild and role IDs

1. In Discord client: **User Settings → Advanced → Developer Mode** (enable).
2. Right-click the server icon → **Copy Server ID**. That's the **Guild ID**.
3. Create the roles `@Contributor`, `@GasTownHall-Team`, `@Maintainer` if they don't
   already exist (see ecosystem plan §1.2 for the full list).
4. Right-click each role → **Copy Role ID**.
5. Drag the bot's own role to the **top** of the role list (or at minimum above
   `@Maintainer`). Discord enforces strict role hierarchy: a bot can only manage
   roles below its own.

## Step 3 — Create the GitHub OAuth app

This is what powers the `/verify` Device Flow.

1. Go to https://github.com/organizations/gastownhall/settings/applications →
   **New OAuth App**.
2. Name: "Gas Town Hall Discord Bot". Homepage: `https://gastownhall.ai`.
   Authorization callback URL: `https://gastownhall.ai` (unused but required).
3. Save. On the app's settings page, check **Enable Device Flow**.
4. Copy the **Client ID**.

## Step 4 — Create a GitHub PAT for org queries

Separate from the OAuth app — the bot uses this to query org membership and PR data.

1. Go to https://github.com/settings/tokens?type=beta → **Generate new token**.
2. Resource owner: `gastownhall`. Repository access: **All repositories**.
3. Permissions:
   - **Repository → Pull requests:** Read-only
   - **Repository → Metadata:** Read-only (auto-added)
   - **Organization → Members:** Read-only
4. Expiration: 1 year. Save the token.

## Step 5 — Deploy the Worker

```bash
cd ~/gastownhall/community/discord-bot
npm install
wrangler login
wrangler kv namespace create VERIFIED_USERS
```

Copy the `id = "..."` printed by the last command into `wrangler.toml` under the
`[[kv_namespaces]]` block (replacing the `REPLACE_WITH_NAMESPACE_ID` placeholder).

Set Worker secrets — wrangler will prompt for each value:

```bash
wrangler secret put DISCORD_PUBLIC_KEY      # Step 1
wrangler secret put DISCORD_BOT_TOKEN       # Step 1
wrangler secret put DISCORD_APPLICATION_ID  # Step 1
wrangler secret put DISCORD_GUILD_ID        # Step 2
wrangler secret put GITHUB_CLIENT_ID        # Step 3
wrangler secret put GITHUB_PAT              # Step 4
wrangler secret put ROLE_CONTRIBUTOR        # Step 2 (role ID)
wrangler secret put ROLE_ORG_MEMBER         # Step 2 (role ID)
wrangler secret put ROLE_MAINTAINER         # Step 2 (role ID, optional)
```

Deploy:

```bash
npm run deploy
```

Wrangler prints the Worker URL (`https://gastownhall-discord-bot.<account>.workers.dev`).

## Step 6 — Wire the Worker to Discord

1. Back in the Discord Developer Portal → **General Information**.
2. Set **Interactions Endpoint URL** to the Worker URL from Step 5.
3. Discord sends a test ping. If it succeeds, the URL saves. If it fails, check:
   - The Worker is deployed (`wrangler tail` to watch logs in real time).
   - `DISCORD_PUBLIC_KEY` matches the Public Key on the Discord app's General Info page.

## Step 7 — Register slash commands

```bash
DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... npm run register
```

This registers `/verify` and `/sync` as guild-scoped commands (instant — no global
propagation delay).

## You're done

In Discord, run `/verify`. The bot replies ephemerally with a code and a link to
https://github.com/login/device. Once authorized, roles are assigned within seconds.

The Worker also runs every 6 hours on a scheduled trigger to re-sync roles for
already-verified users — so newly-merged PRs grant `@Contributor` automatically
without anyone needing to re-verify.

## Day-2 operations

- **Watch live logs:** `wrangler tail`
- **Force a re-sync:** trigger the cron manually via the Cloudflare dashboard
  (Workers → `gastownhall-discord-bot` → Triggers → Cron Triggers → ▶ Trigger)
- **Re-deploy after code changes:** `npm run deploy`
- **Rotate a secret:** `wrangler secret put <NAME>`
- **Inspect verified users:** Cloudflare dashboard → KV → `VERIFIED_USERS` namespace.
  Keys prefixed `discord:` are user records; keys prefixed `cache:` are short-lived
  GitHub query caches; keys prefixed `pending:` are in-flight Device Flow attempts.

## Troubleshooting

- **"Interaction failed"** — Worker unreachable, signature wrong, or 5xx. Run
  `wrangler tail` and re-trigger `/verify` to see the live error.
- **Roles aren't assigned** — bot's role must sit above the roles it manages. Drag
  it to the top of the role list.
- **`/verify` says "still waiting"** — the bot polls GitHub for ~25 seconds. If you
  take longer to authorize, run `/verify` again — it resumes the existing pending
  device code (cached for the code's 15-minute lifetime).
- **Cron isn't firing** — confirm `wrangler.toml` has the `[triggers]` block, and
  check the dashboard under Workers → `gastownhall-discord-bot` → Triggers.
- **Rate-limited by GitHub** — the bot caches org/PR queries for 6 hours in KV. A
  `/verify` shouldn't issue more than a couple of GitHub calls. If you hit limits,
  the cache is broken or the PAT has been swapped without the cache being cleared
  (manually delete the `cache:*` keys in the KV dashboard).

## What the bot does NOT do

- Does not assign `@Stage-7+`, `@Helper`, `@Content-Creator`, or `@Admin`.
- Does not remove unrelated roles. It only adds and refreshes the three roles it
  owns.
- Does not store personal data beyond `discord_id ↔ github_login` in Workers KV.
