import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { apiKeyPrefix } from "../accounts/keys.js";
import type { FdeaService } from "../application/FdeaService.js";
import type {
  ApprovalQuestion,
  ApprovalTool,
  UserChannel,
} from "../application/ports.js";
import { messageOf, type FdeaError } from "../domain/result.js";
import { createTicketSigner } from "./approvalToken.js";
import { BodyTooLarge, readBody } from "./body.js";

/** A secret, or a token and a decision. */
const MAX_FORM_BYTES = 16 * 1024;

const PAGES = {
  schema: {
    tool: "approve_database_schema",
    title: "Approve the database schema",
  },
  access: {
    tool: "approve_access_matrix",
    title: "Approve who can do what",
  },
} as const satisfies Record<string, { tool: ApprovalTool; title: string }>;

type PageName = keyof typeof PAGES;

const PAGE_OF: Record<ApprovalTool, PageName> = {
  approve_database_schema: "schema",
  approve_access_matrix: "access",
};

const PAGE_PATH = /^\/approve\/([\w-]+)\/(schema|access)$/;

export const isApprovalPath = (path: string): boolean => PAGE_PATH.test(path);

/**
 * Never asks through the MCP client: whoever holds the API key can write one
 * that answers by itself. The agent gets a link for the user instead.
 */
export const approvalPageChannel = (baseUrl: () => string): UserChannel => ({
  ask: async ({ tool, project_id: projectId }) => ({
    decision: "unreachable",
    instead: `Ask them to open this page, enter their FDEA approval secret and decide there: ${baseUrl()}/approve/${projectId}/${PAGE_OF[tool]} Do not open the page for them or ask for the secret. Once they have decided, call project_status, which says what they decided.`,
  }),
});

const STYLE = `
:root { color-scheme: light dark; --line: light-dark(#d4d4d8, #3f3f46); --muted: light-dark(#52525b, #a1a1aa); }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: light-dark(#fff, #18181b); color: light-dark(#18181b, #f4f4f5); }
main { max-width: 44rem; margin: 0 auto; padding: 3rem 1.25rem; }
h1 { margin: 0 0 .5rem; font-size: 1.5rem; line-height: 1.25; text-wrap: balance; }
h2 { margin: 0; font-size: 1rem; overflow-wrap: anywhere; }
p { margin: 0 0 1rem; }
section { padding: 1rem 0; border-top: 1px solid var(--line); }
ul { margin: .25rem 0 0; padding-left: 1.25rem; overflow-wrap: anywhere; }
label { display: block; margin-bottom: .375rem; font-weight: 600; }
input { width: 100%; padding: .625rem .75rem; font: inherit; color: inherit; background: transparent; border: 1px solid light-dark(#71717a, #a1a1aa); border-radius: .375rem; }
button { padding: .625rem 1.25rem; font: inherit; font-weight: 600; cursor: pointer; color: inherit; background: transparent; border: 1px solid light-dark(#71717a, #a1a1aa); border-radius: .375rem; }
button.main { color: light-dark(#fff, #18181b); background: light-dark(#18181b, #f4f4f5); border-color: transparent; }
:focus-visible { outline: 3px solid light-dark(#2563eb, #60a5fa); outline-offset: 2px; }
.actions { display: flex; flex-wrap: wrap; gap: .75rem; margin-top: 1rem; }
.decide { position: sticky; bottom: 0; padding: 1rem 0; border-top: 1px solid var(--line); background: inherit; }
.decide .actions { margin: 0; }
main, form { background: inherit; }
.muted { color: var(--muted); }
.error { padding: .75rem 1rem; border-left: 4px solid light-dark(#b91c1c, #f87171); }
`;

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (character) => ESCAPES[character] ?? character);

interface Page {
  readonly status: number;
  readonly title: string;
  readonly body: string;
}

const render = ({ title, body }: Page): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · FDEA</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
${body}
</main>
</body>
</html>
`;

const message = (status: number, title: string, text: string): Page => ({
  status,
  title,
  body: `<p>${escapeHtml(text)}</p>`,
});

/** Shown before anything about the project, which may not even exist. */
const secretForm = (title: string, status = 200, error?: string): Page => ({
  status,
  title,
  body: `<p>Enter your FDEA approval secret to see what your agent wants to build. Nothing is approved until you decide on the next page.</p>
<p class="muted">It starts with fdea_approve_ and comes from whoever runs this server. Never give it to an agent.</p>
${error === undefined ? "" : `<p class="error" role="alert">${escapeHtml(error)}</p>\n`}<form method="post">
<label for="approval_secret">Approval secret</label>
<input id="approval_secret" name="approval_secret" type="password" autocomplete="off" spellcheck="false" required autofocus>
<div class="actions"><button class="main">Continue</button></div>
</form>`,
});

const decisionForm = (
  title: string,
  { question, details }: ApprovalQuestion,
  token: string,
): Page => ({
  status: 200,
  title,
  body: `<p>${escapeHtml(question)}</p>
${details
  .map(
    ({ name, items }) => `<section>
<h2>${escapeHtml(name)}</h2>
${items.length === 0 ? '<p class="muted">Nothing</p>' : `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`}
</section>`,
  )
  .join("\n")}
<form class="decide" method="post">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<div class="actions">
<button class="main" name="decision" value="approved">Approve</button>
<button name="decision" value="rejected">Reject</button>
</div>
</form>`,
});

export interface ApprovalPagesOptions {
  readonly authenticateApprover: (
    secret: string,
  ) => Promise<{ readonly id: string } | undefined>;
  readonly serviceFor: (accountId: string) => FdeaService;
  readonly log: (message: string) => void;
}

/**
 * Where the user of a cloud server approves. The approval secret opens the page,
 * not the API key, which the agent holds. The decision then carries a signed
 * token of what the page showed instead of the secret, which is never sent back.
 */
export const createApprovalPages = (options: ApprovalPagesOptions) => {
  const signer = createTicketSigner();

  const failure = (title: string, error: FdeaError): Page => {
    switch (error.tag) {
      case "project_not_found":
        return message(
          404,
          title,
          "The account of this approval secret has no such project. Check the link and the secret.",
        );
      case "approval_pending":
        return message(
          409,
          title,
          "The project changed after you opened this page, so nothing was recorded. Open the link again to see what it says now.",
        );
      case "invalid_input":
      case "not_ready":
        return message(
          409,
          title,
          "This project has nothing to approve here at the moment. Go back to your agent.",
        );
      default:
        options.log(`Approval page failed: ${error.message}`);
        return message(
          500,
          title,
          "FDEA could not read or save the project. Nothing was approved. Try again in a moment.",
        );
    }
  };

  const show = async (
    projectId: string,
    name: PageName,
    secret: string,
  ): Promise<Page> => {
    const { tool, title } = PAGES[name];
    let account: { readonly id: string } | undefined;
    try {
      account = await options.authenticateApprover(secret);
    } catch (cause) {
      options.log(`Authentication failed: ${messageOf(cause)}`);
      return secretForm(
        title,
        503,
        "FDEA cannot check approval secrets right now. Try again in a moment.",
      );
    }
    if (account === undefined) {
      return secretForm(
        title,
        403,
        apiKeyPrefix(secret) === undefined
          ? "This approval secret is not valid."
          : "This is an API key. Agents have it, so it cannot approve: enter your approval secret.",
      );
    }
    const shown = await options
      .serviceFor(account.id)
      .describeApproval(projectId, tool);
    if (!shown.ok) return failure(title, shown.error);
    const { digest, ...question } = shown.value;
    const token = signer.sign({
      account_id: account.id,
      project_id: projectId,
      tool,
      digest,
    });
    return decisionForm(title, question, token);
  };

  const decide = async (
    projectId: string,
    name: PageName,
    token: string,
    decision: string | null,
  ): Promise<Page> => {
    const { tool, title } = PAGES[name];
    const ticket = signer.verify(token);
    if (
      ticket === undefined ||
      ticket.project_id !== projectId ||
      ticket.tool !== tool
    ) {
      return secretForm(
        title,
        403,
        "This page has expired and nothing was recorded. Enter your secret again.",
      );
    }
    if (decision !== "approved" && decision !== "rejected") {
      return message(400, title, "Choose Approve or Reject.");
    }
    const decided = await options
      .serviceFor(ticket.account_id)
      .decideApproval(projectId, tool, ticket.digest, decision);
    if (!decided.ok) return failure(title, decided.error);
    return decided.value.approved
      ? message(200, "Approved", "Go back to your agent and tell it to go on.")
      : message(
          200,
          "Rejected",
          "Go back to your agent and tell it what is wrong. It will ask you again once it has corrected the project.",
        );
  };

  const respond = async (req: IncomingMessage, path: string): Promise<Page> => {
    const [, projectId = "", name = ""] = PAGE_PATH.exec(path) ?? [];
    const page = name as PageName;
    const { title } = PAGES[page];
    if (req.method === "GET" || req.method === "HEAD") return secretForm(title);
    if (req.method !== "POST") {
      return message(405, title, "Open this page in a browser.");
    }
    let form: URLSearchParams;
    try {
      form = new URLSearchParams(await readBody(req, MAX_FORM_BYTES));
    } catch (cause) {
      if (!(cause instanceof BodyTooLarge)) throw cause;
      return message(413, title, "The form is too large.");
    }
    const token = form.get("token");
    return token === null
      ? show(projectId, page, form.get("approval_secret")?.trim() ?? "")
      : decide(projectId, page, token, form.get("decision"));
  };

  /** Answers a request whose path `isApprovalPath`. */
  return async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<void> => {
    const page = await respond(req, path);
    res.writeHead(page.status, {
      ...HEADERS,
      ...(page.status === 405 ? { allow: "GET, HEAD, POST" } : {}),
    });
    res.end(render(page));
  };
};
