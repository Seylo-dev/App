// The connected account's organizations (github/orgs.ts) on Settings >
// GitHub. The fake GitHub answers the way github.com does for an
// organization that blocks this panel's OAuth App: it is missing from
// GET /user/orgs (which needs read:org), and only GET
// /user/memberships/orgs/<org> says why, with a 403 and the restrictions
// message. Also: an organization that lets the token in, one checked by
// name, the owner of a repository a service reads through the account, a
// device login without read:org, an account with no organizations, and who
// may ask.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { github, projects, services as serviceOps } from "@seylo/ops";
import { eq } from "drizzle-orm";
import { overrideGithubEndpoints } from "../src/auth/github-device";
import { gitCredentials, services } from "../src/db/schema";
import { loadService } from "../src/modules/services/rows";
import { readSpec } from "../src/modules/services/spec";
import { getSetting } from "../src/settings";
import { FakeFleet } from "./fake-fleet";
import { callOp, createUser, type TestPanel, testPanel } from "./helpers";

const tokens = {
  /** lee's device login with repo and read:org. */
  device: `gho_${"a".repeat(36)}`,
  /** lee's device login from before the panel asked for read:org. */
  repoOnly: `gho_${"b".repeat(36)}`,
  /** solo's device login: solo is in no organization. */
  solo: `gho_${"c".repeat(36)}`,
  /** lee's pasted classic token. */
  classic: `ghp_${"d".repeat(36)}`,
  /** A token GitHub revoked. */
  revoked: `gho_${"e".repeat(36)}`,
};

const scopesOf: Record<string, string> = {
  [tokens.device]: "read:org, repo",
  [tokens.repoOnly]: "repo",
  [tokens.solo]: "read:org, repo",
  [tokens.classic]: "read:org, repo",
};

const restricted = (org: string) =>
  `Although you appear to have the correct authorization credentials, the \`${org}\` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited. For more information on these restrictions, including how to approve this app, visit https://docs.github.com/articles/restricting-access-to-your-organization-s-data/`;

interface FakeOrg {
  role: "admin" | "member";
  state?: "active" | "pending";
  /** Restricts OAuth app access and has not approved the panel's OAuth App. */
  blocks?: boolean;
  /** Requires SAML single sign-on the token has not been authorized for. */
  sso?: boolean;
  /** lee's membership is public (GET /users/lee/orgs lists it). */
  public?: boolean;
}

let panel: TestPanel;
let cookie: string;
const realFetch = globalThis.fetch;
let calls: { host: string; path: string; body: unknown }[];
/** lee's organizations; solo has none. */
let orgs: Record<string, FakeOrg>;
let rateLimited: boolean;

function fakeGithub() {
  calls = [];
  rateLimited = false;
  orgs = {
    acme: { role: "admin" },
    "Beta-Labs": { role: "member" },
    // A new organization: OAuth app access restrictions are on by default, and lee's membership is private.
    Starsell: { role: "admin", blocks: true },
    // Blocks the App too, but lee's membership is public.
    Gamma: { role: "member", blocks: true, public: true },
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ host: url.host, path: url.pathname, body });
    const json = (status: number, data: unknown, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...extra } });
    if (url.host === "github.com" && url.pathname === "/login/device/code")
      return json(200, {
        device_code: "dev-code",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        interval: 5,
      });
    if (url.host !== "api.github.com") return realFetch(input, init);
    const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer /, "");
    if (auth === tokens.revoked) return json(401, { message: "Bad credentials" });
    if (rateLimited) return json(403, { message: "API rate limit exceeded for user ID 1." }, { "x-ratelimit-remaining": "0" });
    const mine = auth === tokens.solo ? {} : orgs;
    if (url.pathname === "/user/orgs") {
      if (!scopesOf[auth]?.includes("read:org"))
        return json(403, { message: "You need at least read:org scope or user scope to list your organizations." });
      // Only the organizations that let the token in.
      return json(
        200,
        Object.entries(mine)
          .filter(([, org]) => !org.blocks && !org.sso)
          .map(([login]) => ({ login })),
      );
    }
    if (url.pathname === "/users/lee/orgs" || url.pathname === "/users/solo/orgs") {
      const owner = url.pathname.split("/")[2];
      const list = owner === "lee" ? orgs : {};
      return json(
        200,
        Object.entries(list)
          .filter(([, org]) => org.public)
          .map(([login]) => ({ login })),
      );
    }
    if (url.pathname.startsWith("/user/memberships/orgs/")) {
      const asked = decodeURIComponent(url.pathname.split("/").pop() ?? "");
      const entry = Object.entries(mine).find(([login]) => login.toLowerCase() === asked.toLowerCase());
      if (!entry) return json(404, { message: "Not Found" });
      const [login, org] = entry;
      if (org.blocks) return json(403, { message: restricted(login) });
      if (org.sso)
        return json(403, {
          message: "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.",
        });
      return json(200, { state: org.state ?? "active", role: org.role, organization: { login } });
    }
    return json(404, { message: "Not Found" });
  }) as typeof fetch;
}

beforeEach(async () => {
  panel = testPanel();
  ({ cookie } = await createUser(panel, "owner"));
  fakeGithub();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  panel.close();
});

function connectAccount(token = tokens.device, options: { login?: string; origin?: "device" | "github_token" } = {}) {
  const login = options.login ?? (token === tokens.solo ? "solo" : "lee");
  return panel.deps.db
    .insert(gitCredentials)
    .values({
      name: `GitHub (${login})`,
      kind: "token",
      host: "github.com",
      username: login,
      secretSealed: panel.deps.secrets.seal(token, "git.credential"),
      origin: options.origin ?? "device",
      githubLogin: login,
      scopes: (scopesOf[token] ?? "").replace(/\s/g, ""),
    })
    .returning()
    .get();
}

const listOrgs = (as = cookie) => callOp(panel, github.accountOrgs, {}, { cookie: as });
const memberships = () => calls.filter((c) => c.path.startsWith("/user/memberships/orgs/")).map((c) => c.path.split("/").pop());

describe("the account's organizations", () => {
  test("an organization that blocks the OAuth App is blocked, with GitHub's page for the panel's OAuth App", async () => {
    // The OAuth App is the one githubEndpoints names (a configured client id here), the one the device login used.
    overrideGithubEndpoints(panel.deps.db, { clientId: "Ov23liTestClient000" });
    connectAccount();
    const res = await listOrgs();
    expect(res.status).toBe(200);
    expect(res.body.connectUrl).toBe("https://github.com/settings/connections/applications/Ov23liTestClient000");
    expect(res.body.needsReadOrg).toBe(false);
    // Gamma is missing from /user/orgs but public: the membership answer says it blocks the App. Blocked ones come first.
    expect(res.body.orgs[0]).toEqual({ login: "Gamma", status: "blocked", role: null, message: null });
    // Starsell blocks it too, but GitHub hides it everywhere: it is not listed until checked by name.
    expect(res.body.orgs.map((o: { login: string }) => o.login)).not.toContain("Starsell");
  });

  test("an organization that lets the token in is allowed, with the account's role", async () => {
    connectAccount();
    const res = await listOrgs();
    expect(res.body.orgs).toEqual([
      { login: "Gamma", status: "blocked", role: null, message: null },
      { login: "acme", status: "allowed", role: "owner", message: null },
      { login: "Beta-Labs", status: "allowed", role: "member", message: null },
    ]);
    expect(Date.parse(res.body.checkedAt)).toBeGreaterThan(Date.now() - 60_000);
  });

  test("an account in no organization gets an empty list", async () => {
    connectAccount(tokens.solo);
    const res = await listOrgs();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ orgs: [], needsReadOrg: false });
    expect(memberships()).toEqual([]);
  });

  test("an organization checked by name is kept, in GitHub's spelling; one the account is not in is refused", async () => {
    connectAccount();
    const checked = await callOp(panel, github.checkAccountOrg, { org: "starsell" }, { cookie });
    expect(checked.status).toBe(200);
    // The restrictions message names the organization as GitHub spells it.
    expect(checked.body).toEqual({ login: "Starsell", status: "blocked", role: null, message: null });
    expect(getSetting(panel.deps.db, "githubAccountOrgs")).toEqual(["Starsell"]);
    const list = await listOrgs();
    expect(list.body.orgs.filter((o: { status: string }) => o.status === "blocked").map((o: { login: string }) => o.login)).toEqual([
      "Gamma",
      "Starsell",
    ]);

    const missing = await callOp(panel, github.checkAccountOrg, { org: "nope" }, { cookie });
    expect(missing.status).toBe(404);
    expect(missing.body.error.details?.field).toBe("org");
    expect(missing.body.error.message).toContain("@lee is not a member of nope");
    expect(getSetting(panel.deps.db, "githubAccountOrgs")).toEqual(["Starsell"]);
  });

  test("checking again after an owner grants the App shows it allowed, once", async () => {
    connectAccount();
    await callOp(panel, github.checkAccountOrg, { org: "Starsell" }, { cookie });
    expect((await listOrgs()).body.orgs.find((o: { login: string }) => o.login === "Starsell")?.status).toBe("blocked");
    // An owner clicked Grant on GitHub: /user/orgs lists it now, and the membership answers.
    orgs.Starsell = { role: "admin" };
    const again = await listOrgs();
    expect(again.body.orgs.filter((o: { login: string }) => o.login === "Starsell")).toEqual([
      { login: "Starsell", status: "allowed", role: "owner", message: null },
    ]);
    // Asked once each, though /user/orgs and the checked names both have it.
    expect(memberships().filter((name) => name?.toLowerCase() === "starsell")).toHaveLength(3);
  });

  test("a name checked by hand drops off once the account leaves the organization", async () => {
    connectAccount();
    await callOp(panel, github.checkAccountOrg, { org: "Starsell" }, { cookie });
    delete orgs.Starsell;
    const res = await listOrgs();
    expect(res.body.orgs.map((o: { login: string }) => o.login)).not.toContain("Starsell");
    expect(getSetting(panel.deps.db, "githubAccountOrgs")).toEqual([]);
  });

  test("the owner of a repository a service reads through the account is checked without asking", async () => {
    const account = connectAccount();
    const fleet = new FakeFleet(panel);
    const nodeId = fleet.addNode("node-a", { canBuild: true, panelNode: true });
    const projectId = (await callOp(panel, projects.create, { name: "shop" }, { cookie })).body.id as string;
    const id = (await callOp(panel, serviceOps.create, { projectId, name: "web", kind: "app", nodeId }, { cookie })).body.id as string;
    const spec = readSpec(loadService(panel.deps.db, id).spec);
    const source = {
      type: "github",
      installationId: null,
      accountId: account.id,
      repo: "Starsell/shop",
      branch: "main",
      deployOnPush: false,
    };
    panel.deps.db
      .update(services)
      .set({ spec: { ...spec, source } as typeof spec })
      .where(eq(services.id, id))
      .run();
    const res = await listOrgs();
    expect(res.body.orgs).toContainEqual({ login: "Starsell", status: "blocked", role: null, message: null });
  });

  test("an invitation not yet accepted, and an organization that needs single sign-on, say so", async () => {
    orgs.invited = { role: "member", state: "pending", public: true };
    orgs.Corp = { role: "member", sso: true, public: true };
    connectAccount();
    const res = await listOrgs();
    expect(res.body.orgs).toContainEqual({ login: "invited", status: "invited", role: "member", message: null });
    const corp = res.body.orgs.find((o: { login: string }) => o.login === "Corp");
    expect(corp).toMatchObject({ status: "unknown", role: null });
    expect(corp.message).toContain("SAML enforcement");
  });

  test("a pasted token has no OAuth App page to send people to", async () => {
    connectAccount(tokens.classic, { origin: "github_token" });
    const res = await listOrgs();
    expect(res.body.connectUrl).toBeNull();
    expect(res.body.orgs.map((o: { login: string }) => o.login)).toContain("acme");
  });
});

describe("a device login without read:org", () => {
  test("needsReadOrg, the organization list GitHub would refuse is not asked, and connecting again asks for read:org", async () => {
    connectAccount(tokens.repoOnly);
    const res = await listOrgs();
    expect(res.status).toBe(200);
    expect(res.body.needsReadOrg).toBe(true);
    expect(calls.some((c) => c.path === "/user/orgs")).toBe(false);
    // The public memberships still come through.
    expect(res.body.orgs.map((o: { login: string }) => o.login)).toEqual(["Gamma"]);

    overrideGithubEndpoints(panel.deps.db, { clientId: "Ov23liTestClient000" });
    const start = await callOp(panel, github.deviceStart, {}, { cookie });
    expect(start.status).toBe(200);
    expect(calls.find((c) => c.path === "/login/device/code")?.body).toEqual({ client_id: "Ov23liTestClient000", scope: "repo read:org" });
  });

  test("a name it cannot find says the scope may be why", async () => {
    connectAccount(tokens.repoOnly);
    const res = await callOp(panel, github.checkAccountOrg, { org: "nope" }, { cookie });
    expect(res.status).toBe(404);
    expect(res.body.error.message).toContain("no read:org scope");
  });
});

describe("errors and access", () => {
  test("no connected account is NOT_FOUND", async () => {
    expect((await listOrgs()).status).toBe(404);
    expect((await callOp(panel, github.checkAccountOrg, { org: "acme" }, { cookie })).status).toBe(404);
  });

  test("a rate limit is UNAVAILABLE and a revoked token says to connect again", async () => {
    connectAccount();
    rateLimited = true;
    const limited = await listOrgs();
    expect(limited.status).toBe(503);
    expect(limited.body.error.details?.reason).toBe("rateLimited");
    rateLimited = false;
    panel.deps.db.delete(gitCredentials).run();
    connectAccount(tokens.revoked);
    const revoked = await listOrgs();
    expect(revoked.status).toBe(409);
    expect(revoked.body.error.message).toContain("Connect the account again");
  });

  test("only github.manage sees the organizations or checks one", async () => {
    connectAccount();
    const member = await createUser(panel, "member");
    expect((await listOrgs(member.cookie)).status).toBe(403);
    expect((await callOp(panel, github.checkAccountOrg, { org: "acme" }, { cookie: member.cookie })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  test("disconnecting forgets the names checked by hand", async () => {
    connectAccount();
    await callOp(panel, github.checkAccountOrg, { org: "Starsell" }, { cookie });
    expect((await callOp(panel, github.deviceDisconnect, {}, { cookie })).status).toBe(200);
    expect(getSetting(panel.deps.db, "githubAccountOrgs")).toBeUndefined();
  });
});
