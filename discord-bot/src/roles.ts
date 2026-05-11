const GITHUB_API = "https://api.github.com";
const ORG = "gastownhall";
const CACHE_TTL_SECONDS = 6 * 60 * 60;

export interface RolesEnv {
  GITHUB_PAT: string;
  VERIFIED_USERS: KVNamespace;
}

export async function fetchOrgMembers(env: RolesEnv): Promise<Set<string>> {
  return new Set(await getCached(env, "cache:org_members", () => fetchOrgMembersFresh(env)));
}

export async function fetchContributors(env: RolesEnv): Promise<Set<string>> {
  return new Set(await getCached(env, "cache:contributors", () => fetchContributorsFresh(env)));
}

export async function fetchAdminTeamMembers(env: RolesEnv): Promise<Set<string>> {
  return new Set(await getCached(env, "cache:admins", () => fetchAdminsFresh(env)));
}

async function getCached(
  env: RolesEnv,
  key: string,
  compute: () => Promise<string[]>,
): Promise<string[]> {
  const cached = await env.VERIFIED_USERS.get<string[]>(key, "json");
  if (cached) return cached;
  const value = await compute();
  await env.VERIFIED_USERS.put(key, JSON.stringify(value), {
    expirationTtl: CACHE_TTL_SECONDS,
  });
  return value;
}

async function ghPaginate<T>(env: RolesEnv, path: string): Promise<T[]> {
  const all: T[] = [];
  let page = 1;
  while (true) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${GITHUB_API}${path}${sep}per_page=100&page=${page}`, {
      headers: {
        Authorization: `Bearer ${env.GITHUB_PAT}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "gastownhall-discord-bot",
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub ${path} page ${page}: ${res.status} ${await res.text()}`);
    }
    const items = (await res.json()) as T[];
    if (!items.length) break;
    all.push(...items);
    if (items.length < 100) break;
    page++;
  }
  return all;
}

async function fetchOrgMembersFresh(env: RolesEnv): Promise<string[]> {
  const members = await ghPaginate<{ login: string }>(env, `/orgs/${ORG}/members`);
  return members.map((m) => m.login.toLowerCase());
}

interface RepoSummary {
  name: string;
  archived: boolean;
  fork: boolean;
}

interface PullSummary {
  merged_at: string | null;
  user: { login: string; type: string } | null;
  base: { ref: string } | null;
}

async function fetchContributorsFresh(env: RolesEnv): Promise<string[]> {
  const repos = await ghPaginate<RepoSummary>(env, `/orgs/${ORG}/repos`);
  const logins = new Set<string>();
  for (const repo of repos) {
    if (repo.archived || repo.fork) continue;
    const prs = await ghPaginate<PullSummary>(
      env,
      `/repos/${ORG}/${repo.name}/pulls?state=closed`,
    );
    for (const pr of prs) {
      if (!pr.merged_at) continue;
      if (!pr.user || pr.user.type !== "User") continue;
      const baseRef = pr.base?.ref;
      if (baseRef !== "main" && baseRef !== "master") continue;
      logins.add(pr.user.login.toLowerCase());
    }
  }
  return [...logins];
}

async function fetchAdminsFresh(env: RolesEnv): Promise<string[]> {
  const teams = await ghPaginate<{ slug: string }>(env, `/orgs/${ORG}/teams`);
  const logins = new Set<string>();
  for (const team of teams) {
    if (!team.slug.endsWith("-admin")) continue;
    const members = await ghPaginate<{ login: string }>(
      env,
      `/orgs/${ORG}/teams/${team.slug}/members`,
    );
    for (const m of members) logins.add(m.login.toLowerCase());
  }
  return [...logins];
}
