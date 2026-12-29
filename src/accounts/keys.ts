import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** fdea_<prefix>_<secret>: the prefix finds the key, the secret proves it. */
const API_KEY = /^fdea_([0-9a-f]{8})_([A-Za-z0-9_-]{43})$/;

export interface IssuedKey {
  readonly key: string;
  readonly prefix: string;
  readonly hash: string;
}

export const hashApiKey = (key: string): string =>
  createHash("sha256").update(key, "utf8").digest("hex");

export const issueApiKey = (): IssuedKey => {
  const prefix = randomBytes(4).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const key = `fdea_${prefix}_${secret}`;
  return { key, prefix, hash: hashApiKey(key) };
};

/** The key's prefix, or undefined when the value is not an FDEA API key. */
export const apiKeyPrefix = (key: string): string | undefined =>
  API_KEY.exec(key)?.[1];

export const matchesHash = (key: string, storedHash: string): boolean => {
  const actual = Buffer.from(hashApiKey(key), "hex");
  const expected = Buffer.from(storedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

/** The token of an `Authorization: Bearer <token>` header. */
export const bearerToken = (header: string | undefined): string | undefined => {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match?.[1];
};

export const ACCOUNT_HANDLE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
