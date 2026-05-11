import {
  fetchAdminTeamMembers,
  fetchContributors,
  fetchOrgMembers,
  type RolesEnv,
} from "./roles";

interface Env extends RolesEnv {
  DISCORD_PUBLIC_KEY: string;
  DISCORD_BOT_TOKEN: string;
  DISCORD_APPLICATION_ID: string;
  DISCORD_GUILD_ID: string;
  GITHUB_CLIENT_ID: string;
  ROLE_CONTRIBUTOR: string;
  ROLE_ORG_MEMBER: string;
  ROLE_MAINTAINER?: string;
}

interface VerifiedRecord {
  github_login: string;
  verified_at: number;
}

interface PendingDeviceFlow {
  device_code: string;
  expires_at: number;
  interval: number;
}

interface DiscordInteraction {
  type: number;
  token: string;
  data?: { name: string };
  member?: { user?: { id: string } };
  user?: { id: string };
}

const DISCORD_API = "https://discord.com/api/v10";
const GITHUB_API = "https://api.github.com";
const POLL_BUDGET_MS = 25_000;
const EPHEMERAL = 1 << 6;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    const signature = request.headers.get("X-Signature-Ed25519");
    const timestamp = request.headers.get("X-Signature-Timestamp");
    if (!signature || !timestamp) {
      return new Response("Missing signature headers", { status: 401 });
    }

    const body = await request.text();
    const valid = await verifySignature(env.DISCORD_PUBLIC_KEY, signature, timestamp, body);
    if (!valid) {
      return new Response("Invalid signature", { status: 401 });
    }

    const interaction = JSON.parse(body) as DiscordInteraction;

    if (interaction.type === 1) {
      return Response.json({ type: 1 });
    }

    if (interaction.type === 2) {
      return handleCommand(interaction, env, ctx);
    }

    return new Response("Unknown interaction type", { status: 400 });
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(resyncAllUsers(env));
  },
};

async function handleCommand(
  interaction: DiscordInteraction,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const name = interaction.data?.name;
  const discordId = interaction.member?.user?.id ?? interaction.user?.id;

  if (!discordId) {
    return ephemeralResponse("Could not determine your Discord ID.");
  }

  if (name === "verify") {
    const existing = await env.VERIFIED_USERS.get<VerifiedRecord>(`discord:${discordId}`, "json");
    if (existing) {
      ctx.waitUntil(syncOneUser(discordId, existing.github_login, env, interaction.token, true));
      return deferredEphemeralResponse();
    }
    ctx.waitUntil(runDeviceFlow(discordId, env, interaction.token));
    return deferredEphemeralResponse();
  }

  if (name === "sync") {
    const existing = await env.VERIFIED_USERS.get<VerifiedRecord>(`discord:${discordId}`, "json");
    if (!existing) {
      return ephemeralResponse("You haven't verified yet. Run `/verify` first.");
    }
    ctx.waitUntil(syncOneUser(discordId, existing.github_login, env, interaction.token, false));
    return deferredEphemeralResponse();
  }

  return ephemeralResponse(`Unknown command: ${name}`);
}

async function runDeviceFlow(discordId: string, env: Env, interactionToken: string): Promise<void> {
  const pendingKey = `pending:${discordId}`;
  let pending = await env.VERIFIED_USERS.get<PendingDeviceFlow>(pendingKey, "json");

  if (!pending || pending.expires_at < Date.now()) {
    const codeRes = await fetch("https://github.com/login/device/code", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "gastownhall-discord-bot",
      },
      body: new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID,
        scope: "read:user",
      }),
    });

    if (!codeRes.ok) {
      await sendFollowup(env, interactionToken, `GitHub device flow failed: ${codeRes.status}`);
      return;
    }

    const code = (await codeRes.json()) as {
      device_code: string;
      user_code: string;
      verification_uri: string;
      expires_in: number;
      interval: number;
    };

    pending = {
      device_code: code.device_code,
      expires_at: Date.now() + code.expires_in * 1000,
      interval: code.interval,
    };

    await env.VERIFIED_USERS.put(pendingKey, JSON.stringify(pending), {
      expirationTtl: code.expires_in,
    });

    await sendFollowup(
      env,
      interactionToken,
      [
        "**Link your GitHub account:**",
        "",
        `1. Visit <${code.verification_uri}>`,
        `2. Enter code: \`${code.user_code}\``,
        "3. Authorize the Gas Town Hall app",
        "",
        "I'll watch for ~25s. If it takes longer, run `/verify` again to resume.",
      ].join("\n"),
    );
  }

  const githubLogin = await pollDeviceFlow(env, pending);

  if (!githubLogin) {
    await sendFollowup(
      env,
      interactionToken,
      "Still waiting for GitHub authorization. Run `/verify` again once you've authorized.",
    );
    return;
  }

  await env.VERIFIED_USERS.delete(pendingKey);
  await env.VERIFIED_USERS.put(
    `discord:${discordId}`,
    JSON.stringify({ github_login: githubLogin, verified_at: Date.now() } satisfies VerifiedRecord),
  );
  await env.VERIFIED_USERS.put(`github:${githubLogin.toLowerCase()}`, discordId);

  await syncOneUser(discordId, githubLogin, env, interactionToken, false);
}

async function pollDeviceFlow(env: Env, pending: PendingDeviceFlow): Promise<string | null> {
  const start = Date.now();
  let interval = pending.interval;

  while (Date.now() - start < POLL_BUDGET_MS) {
    await sleep(interval * 1000);

    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "gastownhall-discord-bot",
      },
      body: new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID,
        device_code: pending.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });

    const data = (await res.json()) as {
      access_token?: string;
      error?: string;
    };

    if (data.access_token) {
      const userRes = await fetch(`${GITHUB_API}/user`, {
        headers: {
          Authorization: `Bearer ${data.access_token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "gastownhall-discord-bot",
        },
      });
      if (!userRes.ok) return null;
      const user = (await userRes.json()) as { login: string };
      return user.login;
    }

    if (data.error === "authorization_pending") continue;
    if (data.error === "slow_down") {
      interval += 5;
      continue;
    }
    if (data.error === "access_denied" || data.error === "expired_token") return null;
  }

  return null;
}

async function syncOneUser(
  discordId: string,
  githubLogin: string,
  env: Env,
  interactionToken: string,
  alreadyVerified: boolean,
): Promise<void> {
  const login = githubLogin.toLowerCase();
  const [orgMembers, contributors, admins] = await Promise.all([
    fetchOrgMembers(env),
    fetchContributors(env),
    fetchAdminTeamMembers(env),
  ]);

  const assignments: Array<{ roleId: string | undefined; shouldHave: boolean; label: string }> = [
    { roleId: env.ROLE_CONTRIBUTOR, shouldHave: contributors.has(login), label: "@Contributor" },
    { roleId: env.ROLE_ORG_MEMBER, shouldHave: orgMembers.has(login), label: "@GasTownHall-Team" },
    { roleId: env.ROLE_MAINTAINER, shouldHave: admins.has(login), label: "@Maintainer" },
  ];

  const granted: string[] = [];
  for (const a of assignments) {
    if (!a.roleId) continue;
    await setRole(env, discordId, a.roleId, a.shouldHave);
    if (a.shouldHave) granted.push(a.label);
  }

  const prefix = alreadyVerified
    ? `Already linked as **${githubLogin}**.`
    : `Linked as **${githubLogin}** on GitHub.`;
  const roleList = granted.length ? granted.join(", ") : "no auto-roles match yet";
  await sendFollowup(env, interactionToken, `${prefix} Roles: ${roleList}.`);
}

async function resyncAllUsers(env: Env): Promise<void> {
  const [orgMembers, contributors, admins] = await Promise.all([
    fetchOrgMembers(env),
    fetchContributors(env),
    fetchAdminTeamMembers(env),
  ]);

  let cursor: string | undefined;
  do {
    const list = await env.VERIFIED_USERS.list({ prefix: "discord:", cursor });
    for (const key of list.keys) {
      const discordId = key.name.slice("discord:".length);
      const record = await env.VERIFIED_USERS.get<VerifiedRecord>(key.name, "json");
      if (!record) continue;

      const login = record.github_login.toLowerCase();
      await setRole(env, discordId, env.ROLE_CONTRIBUTOR, contributors.has(login));
      await setRole(env, discordId, env.ROLE_ORG_MEMBER, orgMembers.has(login));
      if (env.ROLE_MAINTAINER) {
        await setRole(env, discordId, env.ROLE_MAINTAINER, admins.has(login));
      }
    }
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);
}

async function setRole(
  env: Env,
  discordId: string,
  roleId: string | undefined,
  shouldHave: boolean,
): Promise<void> {
  if (!roleId) return;
  const url = `${DISCORD_API}/guilds/${env.DISCORD_GUILD_ID}/members/${discordId}/roles/${roleId}`;
  const res = await fetch(url, {
    method: shouldHave ? "PUT" : "DELETE",
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
  });
  if (!res.ok && res.status !== 404) {
    console.error(`setRole ${shouldHave ? "PUT" : "DELETE"} ${roleId} for ${discordId}: ${res.status}`);
  }
}

async function sendFollowup(env: Env, interactionToken: string, content: string): Promise<void> {
  const url = `${DISCORD_API}/webhooks/${env.DISCORD_APPLICATION_ID}/${interactionToken}`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, flags: EPHEMERAL }),
  });
}

function deferredEphemeralResponse(): Response {
  return Response.json({ type: 5, data: { flags: EPHEMERAL } });
}

function ephemeralResponse(content: string): Response {
  return Response.json({ type: 4, data: { content, flags: EPHEMERAL } });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function verifySignature(
  publicKeyHex: string,
  signatureHex: string,
  timestamp: string,
  body: string,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(publicKeyHex),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "Ed25519",
      key,
      hexToBytes(signatureHex),
      new TextEncoder().encode(timestamp + body),
    );
  } catch {
    return false;
  }
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return bytes;
}
