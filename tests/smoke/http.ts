/** Inertia page object, as Adonis renders it. */
export interface InertiaPage {
  readonly component: string;
  readonly props: Record<string, unknown>;
  readonly version: string | null;
  readonly url: string;
}

export interface Response {
  readonly status: number;
  readonly location: string | undefined;
  readonly body: string;
  readonly page: InertiaPage | undefined;
}

const PAGE_SCRIPT =
  /<script[^>]*data-page="app"[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/;

const parsePage = (body: string, json: boolean): InertiaPage | undefined => {
  try {
    if (json) return JSON.parse(body) as InertiaPage;
    const match = PAGE_SCRIPT.exec(body);
    return match?.[1] === undefined
      ? undefined
      : (JSON.parse(match[1]) as InertiaPage);
  } catch {
    return undefined;
  }
};

/**
 * A browser-like session against one generated application: keeps cookies,
 * echoes the XSRF token, and speaks Inertia once it knows the asset version.
 */
export class Session {
  private readonly cookies = new Map<string, string>();
  private version: string | null = null;

  constructor(private readonly base: string) {}

  private cookieHeader(): string {
    return [...this.cookies]
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");
  }

  private keep(response: globalThis.Response): void {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      if (pair === undefined) continue;
      const index = pair.indexOf("=");
      const key = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (value === "" || /max-age=0|expires=thu, 01 jan 1970/i.test(line))
        this.cookies.delete(key);
      else this.cookies.set(key, value);
    }
  }

  async request(
    method: string,
    path: string,
    options: {
      readonly form?: Record<string, string | number>;
      readonly referer?: string;
      readonly inertia?: boolean;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      accept: "text/html, application/json",
      cookie: this.cookieHeader(),
    };
    const xsrf = this.cookies.get("XSRF-TOKEN");
    if (xsrf !== undefined) headers["x-xsrf-token"] = decodeURIComponent(xsrf);
    if (options.referer !== undefined)
      headers["referer"] = `${this.base}${options.referer}`;
    const inertia = options.inertia !== false && this.version !== null;
    if (inertia) {
      headers["x-inertia"] = "true";
      headers["x-inertia-version"] = this.version ?? "";
      headers["x-requested-with"] = "XMLHttpRequest";
    }
    let body: string | undefined;
    if (options.form !== undefined) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(
        Object.entries(options.form).map(([key, value]): [string, string] => [
          key,
          String(value),
        ]),
      ).toString();
    }
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers,
      redirect: "manual",
      ...(body === undefined ? {} : { body }),
    });
    this.keep(response);
    const text = await response.text();
    const isJson =
      response.headers.get("x-inertia") === "true" ||
      (response.headers.get("content-type") ?? "").includes("json");
    const page = parsePage(text, isJson);
    if (page?.version !== undefined && page.version !== null)
      this.version = page.version;
    const location = response.headers.get("location") ?? undefined;
    return { status: response.status, location, body: text, page };
  }

  get(path: string): Promise<Response> {
    return this.request("GET", path);
  }

  async login(email: string, password: string): Promise<Response> {
    await this.request("GET", "/login", { inertia: false });
    return this.request("POST", "/login", {
      form: { email, password },
      referer: "/login",
    });
  }
}

/** Whether a write was accepted: a redirect that does not bounce back to the form. */
export const accepted = (response: Response, form: string): boolean =>
  (response.status === 302 || response.status === 303) &&
  response.location !== undefined &&
  !response.location.endsWith(form);

export const waitFor = async (
  url: string,
  timeoutMs: number,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status < 500) return true;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
};
