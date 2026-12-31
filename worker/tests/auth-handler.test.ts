import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { APPROVED_COOKIE, approvedClientsCookie, BROWSER_COOKIE } from "../src/auth/cookies";
import { createAuthHandler } from "../src/auth/handler";
import { SESSION_COOKIE } from "../src/auth/session";
import {
  fakeFetch,
  idClaims,
  signJwt,
  TEST_ENV_SETTINGS,
  TEST_SETTINGS,
  testSigningKey,
} from "./authFixtures";
import { Browser } from "./browserFixture";
import { CLIENT_REDIRECT, fakeOAuth, KNOWN_CLIENT_ID } from "./oauthFake";

const ORIGIN = "https://memory.example.com";
const NOW_SECONDS = 1_789_000_000;

async function setup(options: { settings?: Record<string, string | undefined> } = {}) {
  const key = await testSigningKey();
  const oauth = fakeOAuth();
  const fake = fakeFetch({
    [TEST_SETTINGS.jwksUrl]: () => Response.json(key.jwks),
    [TEST_SETTINGS.tokenUrl]: async () =>
      Response.json({
        id_token: await signJwt(
          key.privateKey,
          { alg: "RS256", kid: key.kid },
          idClaims(NOW_SECONDS),
        ),
      }),
  });
  const handler = createAuthHandler({ fetch: fake.fetch, now: () => NOW_SECONDS * 1000 });
  const testEnv = {
    ...env,
    ...TEST_ENV_SETTINGS,
    ...options.settings,
    OAUTH_PROVIDER: oauth.helpers,
  };
  const call = (path: string, init?: RequestInit) =>
    handler.fetch(new Request(`${ORIGIN}${path}`, init), testEnv as never);
  return { call, oauth, fake, key };
}

function authorizeUrl(clientId = KNOWN_CLIENT_ID): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLIENT_REDIRECT,
    scope: "memory",
    state: "client-state",
  });
  return `/authorize?${params}`;
}

function inputValue(html: string, name: string): string {
  return new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1] ?? "";
}

function cookieValue(setCookie: string | null): string {
  return setCookie?.split(";")[0] ?? "";
}

/** The Cookie header a browser sends after receiving this response. */
function cookiesFrom(response: Response): string {
  return response.headers.getSetCookie().map(cookieValue).join("; ");
}

async function approveFlow(call: Awaited<ReturnType<typeof setup>>["call"]) {
  const consent = await call(authorizeUrl());
  const html = await consent.text();
  const browserCookie = cookieValue(consent.headers.get("set-cookie"));
  const body = new URLSearchParams({
    action: "approve",
    consent_id: inputValue(html, "consent_id"),
    csrf: inputValue(html, "csrf"),
  });
  return call("/authorize", {
    method: "POST",
    headers: { cookie: browserCookie, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
}

describe("GET /authorize", () => {
  it("shows a consent page with escaped client details and security headers", async () => {
    const { call } = await setup();
    const response = await call(authorizeUrl());
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("client.example");
    expect(inputValue(html, "consent_id")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(inputValue(html, "csrf")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.headers.get("set-cookie")).toContain("__Host-kd_browser=");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("content-security-policy")).toContain(
      new URL(TEST_SETTINGS.authorizationUrl).origin,
    );
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("refuses an unregistered client", async () => {
    const { call } = await setup();
    expect((await call(authorizeUrl("stranger"))).status).toBe(400);
  });

  it("skips consent for a client this browser already approved", async () => {
    const { call } = await setup();
    const approved = await approveFlow(call);
    const response = await call(authorizeUrl(), { headers: { cookie: cookiesFrom(approved) } });
    expect(response.status).toBe(302);
    expect(response.headers.get("location") ?? "").toContain(TEST_SETTINGS.authorizationUrl);
  });
});

describe("POST /authorize", () => {
  it("sends an approval to Access with PKCE and remembers the client", async () => {
    const { call } = await setup();
    const response = await approveFlow(call);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(TEST_SETTINGS.authorizationUrl);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
    const cookies = cookiesFrom(response);
    expect(cookies).toContain(`${APPROVED_COOKIE}=`);
    expect(cookies).toContain(`${BROWSER_COOKIE}=`);
  });

  it("refuses a form without a matching CSRF token", async () => {
    const { call } = await setup();
    const consent = await call(authorizeUrl());
    const html = await consent.text();
    const response = await call("/authorize", {
      method: "POST",
      headers: {
        cookie: cookiesFrom(consent),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        action: "approve",
        consent_id: inputValue(html, "consent_id"),
        csrf: "wrong",
      }),
    });
    expect(response.status).toBe(403);
  });

  it("returns access_denied to the client when the person cancels", async () => {
    const { call } = await setup();
    const consent = await call(authorizeUrl());
    const html = await consent.text();
    const response = await call("/authorize", {
      method: "POST",
      headers: {
        cookie: cookieValue(consent.headers.get("set-cookie")),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        action: "deny",
        consent_id: inputValue(html, "consent_id"),
        csrf: inputValue(html, "csrf"),
      }),
    });
    const location = new URL(response.headers.get("location") ?? "");
    expect(response.status).toBe(302);
    expect(location.origin + location.pathname).toBe(CLIENT_REDIRECT);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("client-state");
  });

  it("rejects a reused consent id", async () => {
    const { call } = await setup();
    const consent = await call(authorizeUrl());
    const html = await consent.text();
    const send = () =>
      call("/authorize", {
        method: "POST",
        headers: {
          cookie: cookieValue(consent.headers.get("set-cookie")),
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          action: "approve",
          consent_id: inputValue(html, "consent_id"),
          csrf: inputValue(html, "csrf"),
        }),
      });
    expect((await send()).status).toBe(302);
    expect((await send()).status).toBe(403);
  });
});

describe("GET /callback", () => {
  async function callbackFor(call: Awaited<ReturnType<typeof setup>>["call"]) {
    const approved = await approveFlow(call);
    const state = new URL(approved.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const finish = () =>
      call(`/callback?code=access-code&state=${state}`, {
        headers: { cookie: cookiesFrom(approved) },
      });
    return { response: await finish(), finish };
  }

  it("verifies the ID token and completes authorization with the Access subject", async () => {
    const { call, oauth } = await setup();
    const { response } = await callbackFor(call);
    expect(response.status).toBe(302);
    expect(response.headers.get("location") ?? "").toContain("code=issued-code");
    const [completed] = oauth.calls.completeAuthorization;
    expect(completed?.userId).toBe("access-user-123");
    expect(completed?.props).toMatchObject({
      email: "alice@example.com",
      sub: "access-user-123",
      clientId: KNOWN_CLIENT_ID,
    });
    expect(JSON.stringify(completed?.props)).not.toContain("id_token");
  });

  it("rejects a replayed state", async () => {
    const { call, oauth } = await setup();
    const { finish } = await callbackFor(call);
    const replay = await finish();
    expect(replay.status).toBe(400);
    expect(oauth.calls.completeAuthorization).toHaveLength(1);
  });

  it("refuses a token for another audience and never completes authorization", async () => {
    const key = await testSigningKey();
    const oauth = fakeOAuth();
    const fake = fakeFetch({
      [TEST_SETTINGS.jwksUrl]: () => Response.json(key.jwks),
      [TEST_SETTINGS.tokenUrl]: async () =>
        Response.json({
          id_token: await signJwt(
            key.privateKey,
            { alg: "RS256", kid: key.kid },
            idClaims(NOW_SECONDS, { aud: "another-app" }),
          ),
        }),
    });
    const handler = createAuthHandler({ fetch: fake.fetch, now: () => NOW_SECONDS * 1000 });
    const testEnv = { ...env, ...TEST_ENV_SETTINGS, OAUTH_PROVIDER: oauth.helpers };
    const call = (path: string, init?: RequestInit) =>
      handler.fetch(new Request(`${ORIGIN}${path}`, init), testEnv as never);
    const { response } = await callbackFor(call);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("audience");
    expect(oauth.calls.completeAuthorization).toHaveLength(0);
  });
});

describe("a sign-in belongs to the browser that started it", () => {
  const form = (html: string) => ({
    action: "approve",
    consent_id: inputValue(html, "consent_id"),
    csrf: inputValue(html, "csrf"),
  });
  /** Where Access sends a signed-in person back to, given the link that opened it. */
  const callbackFrom = (accessLink: string) =>
    `/callback?code=access-code&state=${new URL(accessLink).searchParams.get("state")}`;

  async function twoPeople() {
    const { call, oauth } = await setup();
    return { oauth, attacker: new Browser(call), victim: new Browser(call) };
  }

  it("refuses a callback for a sign-in that someone else started", async () => {
    const { oauth, attacker, victim } = await twoPeople();
    const consent = await attacker.open(authorizeUrl());
    const { location } = await attacker.open("/authorize", { form: form(consent.html) });

    // The attacker sends the victim that Access link; Access signs the victim in and returns.
    const landed = await victim.open(callbackFrom(location), { crossSite: true });
    expect(landed.status).toBe(400);
    expect(landed.location).toBe("");
    expect(oauth.calls.completeAuthorization).toHaveLength(0);
    expect(victim.cookies.has(SESSION_COOKIE)).toBe(false);
  });

  it("refuses an approval posted from a page that someone else opened", async () => {
    const { attacker, victim } = await twoPeople();
    const consent = await attacker.open(authorizeUrl());
    const forged = { form: form(consent.html), crossSite: true };
    expect((await victim.open("/authorize", forged)).status).toBe(403);

    // Nor when the victim has a sign-in of their own open and the browser sends its cookie.
    const again = await attacker.open(authorizeUrl());
    await victim.open(authorizeUrl());
    expect((await victim.open("/authorize", { form: form(again.html) })).status).toBe(403);
    expect(victim.cookies.has(APPROVED_COOKIE)).toBe(false);
  });

  it("does not sign a browser in to someone else's session", async () => {
    const { attacker, victim } = await twoPeople();
    const { location } = await attacker.open("/review");
    const landed = await victim.open(callbackFrom(location), { crossSite: true });
    expect(landed.status).toBe(400);
    expect(victim.cookies.has(SESSION_COOKIE)).toBe(false);
  });

  it("finishes in the browser that started it, and remembers the approval", async () => {
    const { call, oauth } = await setup();
    const person = new Browser(call);
    const consent = await person.open(authorizeUrl(), { crossSite: true });
    const { location } = await person.open("/authorize", { form: form(consent.html) });
    const landed = await person.open(callbackFrom(location), { crossSite: true });
    expect(landed.location).toContain("code=issued-code");
    expect(oauth.calls.completeAuthorization).toHaveLength(1);
    expect((await person.open(authorizeUrl(), { crossSite: true })).status).toBe(302);
  });

  it("lets several tabs sign in at once, in any order", async () => {
    const { call, oauth } = await setup();
    const person = new Browser(call);
    const first = await person.open(authorizeUrl());
    const second = await person.open("/review?client=default");
    const third = await person.open(authorizeUrl());
    const links = [
      (await person.open("/authorize", { form: form(first.html) })).location,
      second.location,
      (await person.open("/authorize", { form: form(third.html) })).location,
    ];
    const landed: { status: number; location: string }[] = [];
    for (const link of links.reverse()) {
      landed.push(await person.open(callbackFrom(link), { crossSite: true }));
    }
    expect(landed.map((page) => page.status)).toEqual([302, 302, 302]);
    expect(landed[1]?.location).toBe("/review?client=default");
    expect(oauth.calls.completeAuthorization).toHaveLength(2);
  });

  it("asks again for an approval remembered before sign-ins were tied to a browser", async () => {
    const { call } = await setup();
    const signed = await approvedClientsCookie(
      new Request(ORIGIN),
      TEST_SETTINGS.cookieKey,
      KNOWN_CLIENT_ID,
    );
    const old = cookieValue(signed).replace(APPROVED_COOKIE, "__Host-kd_approved");
    expect((await call(authorizeUrl(), { headers: { cookie: old } })).status).toBe(200);
  });
});

describe("setup and unknown routes", () => {
  it("explains which settings are missing without showing any value", async () => {
    const { call } = await setup({
      settings: { ACCESS_CLIENT_SECRET: undefined, ACCESS_JWKS_URL: undefined },
    });
    const response = await call(authorizeUrl());
    const html = await response.text();
    // 503, not 500: the deployment works, it is just not configured yet.
    expect(response.status).toBe(503);
    expect(html).toContain("ACCESS_CLIENT_SECRET");
    expect(html).toContain("ACCESS_JWKS_URL");
    expect(html).not.toContain(TEST_SETTINGS.clientSecret);
  });

  it("returns 404 for anything else", async () => {
    const { call } = await setup();
    expect((await call("/nope")).status).toBe(404);
  });
});
