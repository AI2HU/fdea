import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FdeaService } from "../application/FdeaService.js";
import { bearerToken } from "../accounts/keys.js";
import { messageOf } from "../domain/result.js";
import { createServer } from "./createServer.js";
import {
  approvalPageChannel,
  createApprovalPages,
  isApprovalPath,
} from "./approvalPage.js";
import { BodyTooLarge, readBody } from "./body.js";

export const MCP_PATH = "/mcp";

/** A 50 MB source sent as inline base64, plus the JSON-RPC envelope. */
const MAX_BODY_BYTES = 80 * 1024 * 1024;

export interface AuthenticatedAccount {
  readonly id: string;
  readonly handle: string;
}

export interface HttpMcpOptions {
  readonly host: string;
  readonly port: number;
  /** The account an API key belongs to, or undefined when it is not valid. */
  readonly authenticate: (
    apiKey: string,
  ) => Promise<AuthenticatedAccount | undefined>;
  /** The account whose user holds this approval secret. */
  readonly authenticateApprover: (
    secret: string,
  ) => Promise<AuthenticatedAccount | undefined>;
  readonly serviceFor: (accountId: string) => FdeaService;
  /** Base of the links given to users; by default, as the client connected. */
  readonly publicUrl?: string | undefined;
  readonly log: (message: string) => void;
}

export interface RunningHttpServer {
  readonly url: string;
  close(): Promise<void>;
}

const sendJson = (
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

const rpcError = (code: number, message: string) => ({
  jsonrpc: "2.0",
  error: { code, message },
  id: null,
});

/** An address other machines reach without encryption. */
const isExposed = (baseUrl: string): boolean => {
  if (!URL.canParse(baseUrl)) return false;
  const { protocol, hostname } = new URL(baseUrl);
  return (
    protocol === "http:" &&
    !/^(?:localhost|.*\.localhost|127\.[\d.]+|\[::1\])$/.test(hostname)
  );
};

/** Where the client reached this server, unless the operator says otherwise. */
const baseUrlOf = (req: IncomingMessage): string => {
  // A chain of proxies lists the protocol the client used first.
  const forwarded = /^https\b/i.test(String(req.headers["x-forwarded-proto"]));
  return `${forwarded ? "https" : "http"}://${req.headers.host ?? "localhost"}`;
};

/**
 * Streamable HTTP MCP endpoint for the cloud server. Stateless: every request
 * is authenticated with its API key and served by that account's service. It
 * never asks for an approval through the client, which cannot prove that a
 * person answered: users approve on a page of this server.
 */
export const startHttpMcpServer = async (
  options: HttpMcpOptions,
): Promise<RunningHttpServer> => {
  const approvalPages = createApprovalPages(options);
  let warned = false;
  /** Base of the links to the approval page, where users type their secret. */
  const linkBaseOf = (req: IncomingMessage): string => {
    const base = options.publicUrl ?? baseUrlOf(req);
    if (!warned && isExposed(base)) {
      warned = true;
      options.log(
        `Approval links start with ${base}: approval secrets would travel unencrypted. Set FDEA_PUBLIC_URL to the HTTPS address of this server.`,
      );
    }
    return base;
  };
  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }
    if (isApprovalPath(path)) {
      await approvalPages(req, res, path);
      return;
    }
    if (path !== MCP_PATH) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const token = bearerToken(req.headers.authorization);
    let account: AuthenticatedAccount | undefined;
    try {
      account =
        token === undefined ? undefined : await options.authenticate(token);
    } catch (cause) {
      options.log(`Authentication failed: ${messageOf(cause)}`);
      sendJson(res, 503, rpcError(-32603, "Authentication is unavailable."));
      return;
    }
    if (account === undefined) {
      sendJson(
        res,
        401,
        rpcError(
          -32001,
          "A valid FDEA API key is required (Authorization: Bearer fdea_...).",
        ),
        { "www-authenticate": 'Bearer realm="fdea"' },
      );
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, rpcError(-32000, "Method not allowed."), {
        allow: "POST",
      });
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req, MAX_BODY_BYTES));
    } catch (cause) {
      if (cause instanceof BodyTooLarge) {
        sendJson(res, 413, rpcError(-32600, "The request body is too large."));
      } else {
        sendJson(res, 400, rpcError(-32700, "Parse error."));
      }
      return;
    }

    const user = approvalPageChannel(() => linkBaseOf(req));
    const server = createServer(options.serviceFor(account.id), () => user);
    // No session id generator: stateless, one transport per request.
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    // The SDK's transport type predates exactOptionalPropertyTypes.
    await server.connect(
      transport as unknown as Parameters<typeof server.connect>[0],
    );
    await transport.handleRequest(req, res, body);
  };

  const http = createHttpServer((req, res) => {
    handle(req, res).catch((cause: unknown) => {
      options.log(`Request failed: ${messageOf(cause)}`);
      if (!res.headersSent) {
        sendJson(res, 500, rpcError(-32603, "Internal server error."));
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.port, options.host, () => {
      http.off("error", reject);
      resolve();
    });
  });
  const address = http.address() as AddressInfo;
  const host =
    address.family === "IPv6" ? `[${address.address}]` : address.address;
  return {
    url: `http://${host}:${address.port}${MCP_PATH}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        http.close((error) => (error ? reject(error) : resolve()));
        http.closeAllConnections();
      }),
  };
};
