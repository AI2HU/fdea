import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  ErrorCode,
  McpError,
  type ServerNotification,
  type ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  ApprovalQuestion,
  UserChannel,
  UserReply,
} from "../application/ports.js";
import { outlineText } from "../process/outline.js";

/** Reading a schema takes longer than the default request timeout. */
const ANSWER_TIMEOUT_MS = 10 * 60_000;

/** Clients give up on a silent tool call, often after a minute. */
const HEARTBEAT_MS = 15_000;

/** How the user approves when their client shows no dialogs. */
export type ApprovalFallback = (question: ApprovalQuestion) => string;

type ToolCall = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** Reports progress to clients that asked for it while the user reads. */
const keepAlive = (call: ToolCall, everyMs: number): (() => void) => {
  const progressToken = call._meta?.progressToken;
  if (progressToken === undefined) return () => undefined;
  let progress = 0;
  const timer = setInterval(() => {
    progress += 1;
    call
      .sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress,
          message: "Waiting for the user to decide.",
        },
      })
      .catch(() => clearInterval(timer));
  }, everyMs);
  const stop = (): void => clearInterval(timer);
  call.signal.addEventListener("abort", stop, { once: true });
  return stop;
};

/**
 * Asks through MCP elicitation: the client shows the question to the person
 * and returns their answer, without the agent taking part. An answer that comes
 * after the client gave up on the tool call still counts: it is the user's.
 */
export const elicitationChannel = (
  server: McpServer,
  extra: ToolCall,
  fallback: ApprovalFallback,
  heartbeatMs = HEARTBEAT_MS,
): UserChannel => ({
  ask: async (question): Promise<UserReply> => {
    const instead = fallback(question);
    const unreachable = { decision: "unreachable", instead } as const;
    // Some clients dismiss dialogs by themselves, so the user may not have
    // seen this one.
    const unanswered = { decision: "unanswered", instead } as const;
    if (
      server.server.getClientCapabilities()?.elicitation?.form === undefined
    ) {
      return unreachable;
    }
    const stopHeartbeat = keepAlive(extra, heartbeatMs);
    try {
      const reply = await server.server.elicitInput(
        {
          mode: "form",
          message: `${question.question}\n\n${outlineText(question.details)}`,
          requestedSchema: {
            type: "object",
            properties: {
              decision: {
                type: "string",
                title: "Your decision",
                enum: ["approve", "reject"],
              },
            },
            required: ["decision"],
          },
        },
        {
          timeout: ANSWER_TIMEOUT_MS,
          relatedRequestId: extra.requestId,
        },
      );
      if (reply.action === "decline") return { decision: "rejected" };
      if (reply.action !== "accept") return unanswered;
      switch (reply.content?.["decision"]) {
        case "approve":
          return { decision: "approved" };
        case "reject":
          return { decision: "rejected" };
        default:
          return unanswered;
      }
    } catch (cause) {
      return cause instanceof McpError &&
        cause.code === ErrorCode.MethodNotFound
        ? unreachable
        : unanswered;
    } finally {
      stopHeartbeat();
    }
  },
});
