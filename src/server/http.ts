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
  readonly serviceFor: (accountId: string) => FdeaService;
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

class BodyTooLarge extends Error {}

const readJson = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

/**
 * Streamable HTTP MCP endpoint for the cloud server. Stateless: every request
 * is authenticated with its API key and served by that account's service.
 */
export const startHttpMcpServer = async (
  options: HttpMcpOptions,
): Promise<RunningHttpServer> => {
  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/healthz") {
      sendJson(res, 200, { status: "ok" });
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
      body = await readJson(req);
    } catch (cause) {
      if (cause instanceof BodyTooLarge) {
        sendJson(res, 413, rpcError(-32600, "The request body is too large."));
      } else {
        sendJson(res, 400, rpcError(-32700, "Parse error."));
      }
      return;
    }

    const server = createServer(options.serviceFor(account.id));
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
