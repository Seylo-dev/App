// The connected account's organizations (Settings > GitHub): which ones its
// token reads the private repositories of.
//
// An organization that restricts OAuth app access (on by default for new
// organizations) and has not approved this panel's OAuth App treats a
// device login as if the account were not a member: GET /user/orgs leaves
// it out, its private repositories drop out of GET /user/repos and GET
// /orgs/<org>/repos answers 200 with the public ones, all without an
// error. Only GET /user/memberships/orgs/<org> says so: 403 "... has
// enabled OAuth App access restrictions ...". So the candidates come from
// /user/orgs (the ones that let the token in; it needs read:org), the
// account's public memberships (/users/<login>/orgs), the owners of
// repositories services read through the account, and names checked by
// hand (kept in a setting), and each one is asked with the membership
// endpoint. An owner grants the OAuth App on GitHub's page for it
// (connectUrl); a member requests it there.
//
// Docs: https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions

import { type github as githubOps, OpError } from "@seylo/ops";
import type { Static } from "@sinclair/typebox";
import { sql } from "drizzle-orm";
import { githubAvailable, githubEndpoints } from "../../auth/github-device";
import { services } from "../../db/schema";
import type { Deps } from "../../deps";
import { deleteSetting, getSetting, setSetting } from "../../settings";
import type { GitCredentialRow } from "../git/credentials";
import { accountLogin, accountToken, scopesOf, tokenKindOf } from "./account";
import { GithubApiError, githubPages, githubRequest } from "./api";

declare module "../../settings" {
  interface SettingValues {
    /** Organizations checked by name on Settings > GitHub (github.checkAccountOrg), GitHub's spelling. */
    githubAccountOrgs: string[];
  }
}

export type AccountOrg = Static<typeof githubOps.AccountOrg>;

/** Scopes the device flow asks for: repo to read and clone private repositories, read:org to see the account's organizations. */
export const accountScopes = ["repo", "read:org"];

/** Classic scopes that read organization memberships (admin:org and write:org include read:org). */
const orgScopes = ["read:org", "write:org", "admin:org"];

/** At most this many organizations are checked, a few at a time. */
const maxOrgs = 60;
const parallel = 6;

/** Whether the account's token lacks read:org, so GitHub may hide organizations from it. A fine-grained token has no scopes to say. */
export function needsReadOrg(row: Pick<GitCredentialRow, "origin" | "scopes">): boolean {
  return tokenKindOf(row) === "classic" && !scopesOf(row).some((scope) => orgScopes.includes(scope));
}

/** GitHub's page for this panel's OAuth App: Grant (an owner) or Request (a member) next to each organization. Only a device login has one. */
export function connectUrl(deps: Pick<Deps, "db" | "config">, row: Pick<GitCredentialRow, "origin">): string | null {
  if (row.origin !== "device" || !githubAvailable(deps)) return null;
  const { loginBase, clientId } = githubEndpoints(deps);
  return `${loginBase}/settings/connections/applications/${encodeURIComponent(clientId)}`;
}

/** Rate limits and a revoked token stop the whole check; anything else is about one organization. */
function failure(error: unknown): OpError {
  if (error instanceof GithubApiError && error.rateLimited)
    return new OpError("UNAVAILABLE", "GitHub is rate limiting this connection. Try again in a few minutes.", { reason: "rateLimited" });
  if (error instanceof GithubApiError && error.status === 401)
    return new OpError("CONFLICT", "GitHub no longer accepts the connected account's token. Connect the account again.");
  if (error instanceof OpError) return error;
  return new OpError("UNAVAILABLE", "GitHub did not answer. Try again in a moment.");
}

function stopsEverything(error: unknown): boolean {
  return !(error instanceof GithubApiError) || error.rateLimited || error.status === 401;
}

/** The organization's spelling in GitHub's restrictions message ("the `Acme` organization has enabled ..."). */
function nameInMessage(message: string): string | null {
  return /the `([^`]+)` organization/i.exec(message)?.[1] ?? null;
}

/**
 * Asks GitHub about one organization. null when the account is not a
 * member (404), there is no such organization, or the token may not say.
 */
export async function checkOrg(token: string, org: string): Promise<AccountOrg | null> {
  try {
    const { data } = await githubRequest<{ state?: string; role?: string; organization?: { login?: string } }>(
      `/user/memberships/orgs/${encodeURIComponent(org)}`,
      { auth: token },
    );
    const login = data?.organization?.login ?? org;
    const role = data?.role === "admin" ? "owner" : "member";
    return { login, status: data?.state === "pending" ? "invited" : "allowed", role, message: null };
  } catch (error) {
    if (stopsEverything(error)) throw failure(error);
    const apiError = error as GithubApiError;
    if (apiError.status === 404) return null;
    if (apiError.status === 403 && /OAuth App access restrictions/i.test(apiError.message)) {
      return { login: nameInMessage(apiError.message) ?? org, status: "blocked", role: null, message: null };
    }
    return { login: org, status: "unknown", role: null, message: apiError.message };
  }
}

/** Organization logins from one of GitHub's lists; an answer other than a rate limit or a revoked token counts as none. */
async function orgLogins(path: string, token: string): Promise<string[]> {
  try {
    const orgs = await githubPages<{ login?: unknown }>(path, token, (page) => (Array.isArray(page) ? page : []), 3);
    return orgs.map((o) => o.login).filter((login): login is string => typeof login === "string");
  } catch (error) {
    if (stopsEverything(error)) throw failure(error);
    return [];
  }
}

/** Owners of the repositories services read through the account (not through the App). */
function sourceOwners(deps: Pick<Deps, "db">): string[] {
  const rows = deps.db
    .select({ repo: sql<string | null>`json_extract(${services.spec}, '$.source.repo')` })
    .from(services)
    .where(
      sql`json_extract(${services.spec}, '$.source.type') = 'github' and json_extract(${services.spec}, '$.source.installationId') is null`,
    )
    .all();
  return rows.map((r) => r.repo?.split("/")[0] ?? "").filter(Boolean);
}

export function checkedOrgs(deps: Pick<Deps, "db">): string[] {
  return getSetting(deps.db, "githubAccountOrgs") ?? [];
}

/** Keeps an organization checked by name, in GitHub's spelling. */
export function rememberOrg(deps: Pick<Deps, "db">, login: string): void {
  const rest = checkedOrgs(deps).filter((name) => name.toLowerCase() !== login.toLowerCase());
  setSetting(
    deps.db,
    "githubAccountOrgs",
    [...rest, login].sort((a, b) => a.localeCompare(b)),
  );
}

export function forgetCheckedOrgs(deps: Pick<Deps, "db">): void {
  deleteSetting(deps.db, "githubAccountOrgs");
}

const order: Record<AccountOrg["status"], number> = { blocked: 0, unknown: 1, invited: 2, allowed: 3 };

/** Runs `work` over `items`, `limit` at a time, keeping their order. */
async function inTurns<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i] as T);
    }
  });
  await Promise.all(runners);
  return out;
}

/**
 * The account's organizations and whether its token reads their private
 * repositories, blocked ones first. Asks GitHub every time: an owner may
 * have granted the App a minute ago.
 */
export async function accountOrgs(deps: Pick<Deps, "db" | "secrets" | "config">, row: GitCredentialRow) {
  const token = accountToken(deps.secrets, row);
  const login = accountLogin(row);
  const missingScope = needsReadOrg(row);
  const [listed, publicOrgs] = await Promise.all([
    // Without read:org GitHub refuses the list (403), so it is not asked.
    missingScope ? Promise.resolve([]) : orgLogins("/user/orgs", token),
    login ? orgLogins(`/users/${encodeURIComponent(login)}/orgs`, token) : Promise.resolve([]),
  ]);
  const remembered = checkedOrgs(deps);
  // One check per organization, whatever the spelling; GitHub's own lists come first.
  const candidates = new Map<string, string>();
  for (const name of [...listed, ...publicOrgs, ...remembered, ...sourceOwners(deps)]) {
    if (!candidates.has(name.toLowerCase())) candidates.set(name.toLowerCase(), name);
  }
  const names = [...candidates.values()].slice(0, maxOrgs);
  const checked = await inTurns(names, parallel, (name) => checkOrg(token, name));
  // A name checked by hand that is no longer the account's organization drops off the list
  // (not while the token lacks read:org: GitHub may then say not found for one it is in).
  const gone = new Set(names.filter((_, i) => checked[i] === null).map((n) => n.toLowerCase()));
  const kept = remembered.filter((name) => !gone.has(name.toLowerCase()));
  if (!missingScope && kept.length !== remembered.length) setSetting(deps.db, "githubAccountOrgs", kept);
  const orgs = checked
    .filter((org): org is AccountOrg => org !== null)
    .sort((a, b) => order[a.status] - order[b.status] || a.login.localeCompare(b.login, undefined, { sensitivity: "base" }));
  return { orgs, connectUrl: connectUrl(deps, row), needsReadOrg: missingScope, checkedAt: new Date().toISOString() };
}
