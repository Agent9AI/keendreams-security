type Send = (path: string, init?: RequestInit) => Promise<Response>;
type Visit = { crossSite?: boolean; form?: Record<string, string> };

/**
 * One person's browser: its own cookie jar, applying SameSite the way browsers do. Two of
 * them show what a link or form prepared by one person does when another person opens it.
 */
export class Browser {
  readonly cookies = new Map<string, { value: string; sameSite: string }>();
  private readonly send: Send;

  constructor(send: Send) {
    this.send = send;
  }

  /** `crossSite` marks a navigation started by another site, such as Access or an attacker. */
  async open(path: string, { crossSite = false, form }: Visit = {}) {
    const headers = new Headers();
    const sent = [...this.cookies].filter(
      ([, cookie]) => !crossSite || (cookie.sameSite === "Lax" && !form),
    );
    if (sent.length > 0) {
      headers.set("cookie", sent.map(([name, { value }]) => `${name}=${value}`).join("; "));
    }
    if (form) headers.set("content-type", "application/x-www-form-urlencoded");
    const response = await this.send(path, {
      method: form ? "POST" : "GET",
      headers,
      body: form ? new URLSearchParams(form) : undefined,
    });
    for (const line of response.headers.getSetCookie()) this.store(line);
    return {
      status: response.status,
      location: response.headers.get("location") ?? "",
      html: await response.text(),
    };
  }

  private store(line: string): void {
    const [pair = "", ...attributes] = line.split(";").map((part) => part.trim());
    const name = pair.slice(0, pair.indexOf("="));
    const sameSite = attributes.find((entry) => entry.startsWith("SameSite="));
    this.cookies.set(name, {
      value: pair.slice(pair.indexOf("=") + 1),
      sameSite: sameSite?.slice("SameSite=".length) ?? "Lax",
    });
  }
}
