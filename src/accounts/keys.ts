import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * <start>_<prefix>_<secret>: the prefix finds the credential, the secret proves
 * it. An API key goes in the configuration of an agent. An approval secret
 * belongs to the person and never does, so neither works in place of the other.
 */
const API_KEY = /^fdea_([0-9a-f]{8})_([A-Za-z0-9_-]{43})$/;
const APPROVAL_SECRET = /^fdea_approve_([0-9a-f]{8})_([A-Za-z0-9_-]{43})$/;

export interface IssuedCredential {
  /** The full credential, never stored. */
  readonly value: string;
  readonly prefix: string;
  readonly hash: string;
}

export const hashCredential = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

const issue = (start: string): IssuedCredential => {
  const prefix = randomBytes(4).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const value = `${start}_${prefix}_${secret}`;
  return { value, prefix, hash: hashCredential(value) };
};

export const issueApiKey = (): IssuedCredential => issue("fdea");

export const issueApprovalSecret = (): IssuedCredential =>
  issue("fdea_approve");

/** The key's prefix, or undefined when the value is not an FDEA API key. */
export const apiKeyPrefix = (value: string): string | undefined =>
  API_KEY.exec(value)?.[1];

export const approvalSecretPrefix = (value: string): string | undefined =>
  APPROVAL_SECRET.exec(value)?.[1];

export const matchesHash = (value: string, storedHash: string): boolean => {
  const actual = Buffer.from(hashCredential(value), "hex");
  const expected = Buffer.from(storedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

/** The token of an `Authorization: Bearer <token>` header. */
export const bearerToken = (header: string | undefined): string | undefined => {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match?.[1];
};

export const ACCOUNT_HANDLE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
