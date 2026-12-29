export interface ToolCall {
  /** No JSON-RPC error and no `isError` result. */
  readonly ok: boolean;
  readonly structured: Record<string, unknown> | undefined;
  readonly contentCount: number;
  readonly raw: unknown;
}

/** A minimal Streamable HTTP MCP client for one bearer token. */
export class McpClient {
  private sessionId: string | undefined;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  private async send(
    method: string,
    params: unknown,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId !== undefined)
      headers["mcp-session-id"] = this.sessionId;
    const response = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method,
        params,
      }),
    });
    this.sessionId = response.headers.get("mcp-session-id") ?? this.sessionId;
    const text = await response.text();
    const data = text.trimStart().startsWith("{")
      ? text
      : text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("");
    try {
      return JSON.parse(data) as Record<string, unknown>;
    } catch {
      throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
  }

  async initialize(): Promise<void> {
    const answer = await this.send("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fdea-smoke", version: "1" },
    });
    if (answer["error"] !== undefined)
      throw new Error(JSON.stringify(answer["error"]));
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolCall> {
    const answer = await this.send("tools/call", { name, arguments: args });
    const result = answer["result"] as Record<string, unknown> | undefined;
    const content = result?.["content"];
    return {
      ok: answer["error"] === undefined && result?.["isError"] !== true,
      structured: result?.["structuredContent"] as
        | Record<string, unknown>
        | undefined,
      contentCount: Array.isArray(content) ? content.length : 0,
      raw: answer,
    };
  }
}
