import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const Ticket = z.object({
  account_id: z.string(),
  project_id: z.string(),
  tool: z.enum(["approve_database_schema", "approve_access_matrix"]),
  digest: z.string(),
  expires_at: z.number(),
});

/** What a page showed, to whom. */
export type ApprovalTicket = Omit<z.infer<typeof Ticket>, "expires_at">;

/** Long enough to read a schema. */
const LIFETIME_MS = 15 * 60_000;

/**
 * Signs what a page showed, so that a decision proves its author opened the
 * page with a valid secret and saw this content. The secret lives in this process:
 * a token from before a restart is not accepted.
 */
export const createTicketSigner = (now: () => number = Date.now) => {
  const secret = randomBytes(32);
  const signatureOf = (payload: string): Buffer =>
    createHmac("sha256", secret).update(payload).digest();
  return {
    sign: (ticket: ApprovalTicket): string => {
      const payload = Buffer.from(
        JSON.stringify({ ...ticket, expires_at: now() + LIFETIME_MS }),
      ).toString("base64url");
      return `${payload}.${signatureOf(payload).toString("base64url")}`;
    },
    /** The signed content, or undefined when forged or expired. */
    verify: (token: string): ApprovalTicket | undefined => {
      const [payload = "", signature = ""] = token.split(".");
      const actual = Buffer.from(signature, "base64url");
      const expected = signatureOf(payload);
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      ) {
        return undefined;
      }
      const { expires_at: expiresAt, ...ticket } = Ticket.parse(
        JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
      );
      return expiresAt > now() ? ticket : undefined;
    },
  };
};
