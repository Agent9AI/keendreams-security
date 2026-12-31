import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { approvedClientsCookie } from "../src/auth/cookies";
import { type AuthEnv, createAuthHandler } from "../src/auth/handler";
import { SESSION_COOKIE, sessionCookie } from "../src/auth/session";
import { TEST_ENV_SETTINGS, TEST_SETTINGS } from "./authFixtures";
import { ANALYST, BOB, callTool, registry } from "./mcpFixtures";

const ORIGIN = "https://memory.example.com";
const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const ADMIN = "admin@example.com";
const PAIR = { subject: "asset:web-prod-03", object: "cve:CVE-2026-1234" };

afterEach(async () => {
  await reset();
});

const handler = createAuthHandler({
  fetch: async () => {
    throw new Error("no network in these tests");
  },
  now: () => NOW,
});

function workerEnv(extra: Record<string, string> = {}): AuthEnv {
  return { ...env, ...TEST_ENV_SETTINGS, ...extra } as unknown as AuthEnv;
}

/** Alice reviews acme, Bob reviews beta, and acme holds one proposal Bob must never reach. */
async function twoClients() {
  const reg = registry();
  await reg.setMode(ADMIN, "multi");
  await reg.createClient(ADMIN, "acme", "Acme Corp");
  await reg.createClient(ADMIN, "beta", "Beta Inc");
  await reg.setMember(ADMIN, ANALYST.email, "acme", "reviewer");
  await reg.setMember(ADMIN, BOB.email, "beta", "reviewer");
  const episode = await callTool(ANALYST, "record_episode", {
    client: "acme",
    content: "acme-only evidence about web-prod-03",
    source: "nessus",
  });
  const episodeId = String(episode.data?.episodeId);
  const fact = await callTool(ANALYST, "assert_fact", {
    client: "acme",
    ...PAIR,
    predicate: "HAS_VULN",
    evidence_episode_id: episodeId,
  });
  return { episodeId, factId: String(fact.data?.factId) };
}

async function open(
  path: string,
  email: string,
  form?: Record<string, string>,
  extra: { cookie?: string; env?: Record<string, string> } = {},
) {
  const identity = { sub: `sub-${email}`, email, name: "" };
  const session = (await sessionCookie(TEST_SETTINGS.cookieKey, identity, NOW)).split(";")[0];
  const headers = new Headers({ cookie: `${session}; ${extra.cookie ?? ""}` });
  if (form) headers.set("content-type", "application/x-www-form-urlencoded");
  const response = await handler.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: form ? "POST" : "GET",
      headers,
      body: form ? new URLSearchParams(form) : undefined,
    }),
    workerEnv(extra.env),
  );
  const csrfCookie = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return {
    status: response.status,
    html: await response.text(),
    csrfCookie,
    // An empty queue renders no form, but a person can always read their own cookie.
    csrf: csrfCookie.slice(csrfCookie.indexOf("=") + 1),
  };
}

describe("one client's token cannot reach another client", () => {
  it("refuses every tool, and answers the same for a client that does not exist", async () => {
    const { episodeId, factId } = await twoClients();
    const calls: [string, Record<string, unknown>][] = [
      ["record_episode", { content: "planted", source: "nessus" }],
      ["assert_fact", { ...PAIR, predicate: "HAS_VULN", evidence_episode_id: episodeId }],
      ["find_facts", { status: "proposed" }],
      ["get_entity", { key: PAIR.subject }],
      ["explore_graph", { key: PAIR.subject }],
      ["fact_history", { fact_id: factId }],
      ["list_proposals", {}],
      ["recall", { query: "web-prod-03", include_proposed: true }],
      ["suggest_facts", { episode_id: episodeId }],
    ];
    for (const [tool, args] of calls) {
      const real = await callTool(BOB, tool, { client: "acme", ...args });
      const absent = await callTool(BOB, tool, { client: "no-such-client", ...args });
      expect(real.text, tool).toBe('forbidden_client: you do not have access to client "acme"');
      expect(absent.text, tool).toBe(real.text.replace("acme", "no-such-client"));
    }
  });

  it("does not resolve another client's ids from inside your own", async () => {
    const { episodeId, factId } = await twoClients();
    const lookups: [string, Record<string, unknown>][] = [
      ["fact_history", { fact_id: factId }],
      ["suggest_facts", { episode_id: episodeId }],
      ["assert_fact", { ...PAIR, predicate: "HAS_VULN", evidence_episode_id: episodeId }],
      ["get_entity", { key: PAIR.subject }],
    ];
    for (const [tool, args] of lookups) {
      const result = await callTool(BOB, tool, { client: "beta", ...args });
      expect(result.isError, tool).toBe(true);
      expect(result.text, tool).not.toContain("acme-only evidence");
    }
    const recalled = await callTool(BOB, "recall", {
      client: "beta",
      query: "acme-only evidence web-prod-03",
      include_proposed: true,
    });
    expect(recalled.data?.count).toBe(0);
  });
});

describe("one client's reviewer cannot reach another client's queue", () => {
  it("refuses the page, and a decision aimed at another client's fact", async () => {
    const { factId } = await twoClients();
    const page = await open("/review?client=acme", BOB.email);
    expect(page.status).toBe(403);
    expect(page.html).not.toContain("web-prod-03");

    const own = await open("/review?client=beta", BOB.email);
    expect(own.status).toBe(200);
    const decide = (client: string) =>
      open(
        `/review?client=${client}&action=confirm`,
        BOB.email,
        { csrf: own.csrf, fact_id: factId },
        { cookie: own.csrfCookie },
      );
    const inAcme = await decide("acme");
    expect(inAcme.status).toBe(403);
    expect(inAcme.html).toContain("No access to that client");
    const inBeta = await decide("beta");
    expect(inBeta.status).toBe(409);
    expect(inBeta.html).toContain("does not exist");
    const memory = env.CLIENT_MEMORY.getByName("client:acme");
    expect(await memory.findFacts({ status: "trusted" })).toHaveLength(0);
  });

  it("refuses administration to a reviewer, and changes nothing", async () => {
    await twoClients();
    const own = await open("/review?client=beta", BOB.email);
    const grab = { action: "set_member", client: "acme", email: BOB.email, role: "reviewer" };
    const response = await open(
      "/admin",
      BOB.email,
      { csrf: own.csrf, ...grab },
      { cookie: own.csrfCookie },
    );
    expect(response.status).toBe(403);
    expect(response.html).toContain("Administrators only");
    expect(await registry().listMembers("acme")).toHaveLength(1);
  });
});

describe("cookies and settings that must not open a page", () => {
  it("does not accept the approved-apps cookie as a session", async () => {
    const forged = JSON.stringify({ email: ADMIN, exp: 9_999_999_999 });
    const request = new Request(ORIGIN);
    const approved = await approvedClientsCookie(request, TEST_SETTINGS.cookieKey, forged);
    const value = approved.split(";")[0]?.split("=").slice(1).join("=");
    const response = await handler.fetch(
      new Request(`${ORIGIN}/admin`, { headers: { cookie: `${SESSION_COOKIE}=${value}` } }),
      workerEnv(),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location") ?? "").toContain(TEST_SETTINGS.authorizationUrl);
  });

  it("ignores DEMO_MODE and a demo session on a deployed hostname", async () => {
    const demoEnv = workerEnv({ DEMO_MODE: "on" });
    const local = await handler.fetch(new Request("http://localhost:8787/admin"), demoEnv);
    const demoSession = (local.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(demoSession).toContain(SESSION_COOKIE);

    for (const page of ["/admin", "/review"]) {
      const response = await handler.fetch(
        new Request(`${ORIGIN}${page}`, { headers: { cookie: demoSession } }),
        demoEnv,
      );
      expect(response.status, page).toBe(302);
      expect(response.headers.get("location") ?? "").toContain(TEST_SETTINGS.authorizationUrl);
    }
    expect((await open("/admin", BOB.email, undefined, { env: { DEMO_MODE: "on" } })).status).toBe(
      403,
    );
  });
});
