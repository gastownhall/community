#!/usr/bin/env node
// One-shot to register /verify and /sync as guild-scoped slash commands.
// Re-run after editing the `commands` array below.
//
// Usage:
//   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... \
//     npm run register

const { DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN, DISCORD_GUILD_ID } = process.env;

if (!DISCORD_APPLICATION_ID || !DISCORD_BOT_TOKEN || !DISCORD_GUILD_ID) {
  console.error(
    "Set DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN, and DISCORD_GUILD_ID env vars.",
  );
  process.exit(1);
}

const commands = [
  {
    name: "verify",
    description: "Link your GitHub account to get Gas Town Hall roles",
  },
  {
    name: "sync",
    description: "Re-sync your Discord roles from your linked GitHub account",
  },
];

const url = `https://discord.com/api/v10/applications/${DISCORD_APPLICATION_ID}/guilds/${DISCORD_GUILD_ID}/commands`;

const res = await fetch(url, {
  method: "PUT",
  headers: {
    Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify(commands),
});

if (!res.ok) {
  console.error(`Failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}

const registered = await res.json();
console.log(`Registered ${registered.length} commands:`);
for (const cmd of registered) {
  console.log(`  /${cmd.name} — ${cmd.description}`);
}
