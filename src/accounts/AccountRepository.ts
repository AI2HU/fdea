import { randomBytes } from "node:crypto";
import { isoOf, isUniqueViolation, type Queryable } from "../db/pool.js";
import {
  ACCOUNT_HANDLE,
  apiKeyPrefix,
  approvalSecretPrefix,
  issueApiKey,
  issueApprovalSecret,
  matchesHash,
} from "./keys.js";

export interface Account {
  readonly id: string;
  readonly handle: string;
  readonly created_at: string;
}

export interface AccountListing extends Account {
  readonly active_keys: number;
  readonly has_approval_secret: boolean;
}

export interface CreatedKey {
  readonly handle: string;
  readonly key_id: string;
  readonly prefix: string;
  /** The full key. It is not stored and cannot be shown again. */
  readonly key: string;
}

export interface CreatedApprovalSecret {
  readonly handle: string;
  /** The full secret. It is not stored and cannot be shown again. */
  readonly approval_secret: string;
}

export class AccountError extends Error {}

/** Accounts, their API keys and approval secrets. Only hashes are stored. */
export class AccountRepository {
  constructor(private readonly db: Queryable) {}

  async create(handle: string): Promise<Account> {
    if (!ACCOUNT_HANDLE.test(handle)) {
      throw new AccountError(
        "A handle is 3 to 40 lowercase letters, digits or inner hyphens.",
      );
    }
    try {
      const row = (
        await this.db.query<{ id: string; handle: string; created_at: Date }>(
          "INSERT INTO accounts (id, handle) VALUES ($1, $2) RETURNING id, handle, created_at",
          [`acc_${randomBytes(6).toString("hex")}`, handle],
        )
      ).rows[0];
      if (row === undefined)
        throw new AccountError("The account was not created.");
      return {
        id: row.id,
        handle: row.handle,
        created_at: isoOf(row.created_at),
      };
    } catch (cause) {
      if (isUniqueViolation(cause)) {
        throw new AccountError(`The handle ${handle} is taken.`);
      }
      throw cause;
    }
  }

  async list(): Promise<AccountListing[]> {
    const rows = await this.db.query<{
      id: string;
      handle: string;
      created_at: Date;
      active_keys: string;
      has_approval_secret: boolean;
    }>(`
SELECT a.id, a.handle, a.created_at,
       a.approval_hash IS NOT NULL AS has_approval_secret,
       count(k.id) FILTER (WHERE k.revoked_at IS NULL) AS active_keys
FROM accounts a LEFT JOIN api_keys k ON k.account_id = a.id
GROUP BY a.id ORDER BY a.handle`);
    return rows.rows.map((row) => ({
      id: row.id,
      handle: row.handle,
      created_at: isoOf(row.created_at),
      active_keys: Number(row.active_keys),
      has_approval_secret: row.has_approval_secret,
    }));
  }

  async createKey(handle: string): Promise<CreatedKey> {
    const account = (
      await this.db.query<{ id: string }>(
        "SELECT id FROM accounts WHERE handle = $1",
        [handle],
      )
    ).rows[0];
    if (account === undefined)
      throw new AccountError(`Unknown account ${handle}.`);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const issued = issueApiKey();
      const keyId = `key_${randomBytes(6).toString("hex")}`;
      try {
        await this.db.query(
          "INSERT INTO api_keys (id, account_id, key_prefix, key_hash) VALUES ($1, $2, $3, $4)",
          [keyId, account.id, issued.prefix, issued.hash],
        );
        return {
          handle,
          key_id: keyId,
          prefix: issued.prefix,
          key: issued.value,
        };
      } catch (cause) {
        if (!isUniqueViolation(cause)) throw cause;
      }
    }
    throw new AccountError("Could not issue a unique key prefix; try again.");
  }

  async revokeKey(prefix: string): Promise<{ prefix: string; handle: string }> {
    const row = (
      await this.db.query<{ handle: string }>(
        `UPDATE api_keys k SET revoked_at = now()
         FROM accounts a
         WHERE k.account_id = a.id AND k.key_prefix = $1 AND k.revoked_at IS NULL
         RETURNING a.handle`,
        [prefix],
      )
    ).rows[0];
    if (row === undefined) {
      throw new AccountError(`No active key has the prefix ${prefix}.`);
    }
    return { prefix, handle: row.handle };
  }

  /** Issues the approval secret of an account, in place of any earlier one. */
  async createApprovalSecret(handle: string): Promise<CreatedApprovalSecret> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const issued = issueApprovalSecret();
      try {
        const updated = await this.db.query(
          "UPDATE accounts SET approval_prefix = $2, approval_hash = $3 WHERE handle = $1",
          [handle, issued.prefix, issued.hash],
        );
        if (updated.rowCount !== 1)
          throw new AccountError(`Unknown account ${handle}.`);
        return { handle, approval_secret: issued.value };
      } catch (cause) {
        if (!isUniqueViolation(cause)) throw cause;
      }
    }
    throw new AccountError("Could not issue a unique prefix; try again.");
  }

  /** The account an approval secret belongs to, or undefined. */
  async resolveApprover(secret: string): Promise<Account | undefined> {
    const prefix = approvalSecretPrefix(secret);
    if (prefix === undefined) return undefined;
    const row = (
      await this.db.query<{
        approval_hash: string;
        id: string;
        handle: string;
        created_at: Date;
      }>(
        "SELECT approval_hash, id, handle, created_at FROM accounts WHERE approval_prefix = $1",
        [prefix],
      )
    ).rows[0];
    if (row === undefined || !matchesHash(secret, row.approval_hash))
      return undefined;
    return {
      id: row.id,
      handle: row.handle,
      created_at: isoOf(row.created_at),
    };
  }

  /** The account an active API key belongs to, or undefined. */
  async resolve(key: string): Promise<Account | undefined> {
    const prefix = apiKeyPrefix(key);
    if (prefix === undefined) return undefined;
    const row = (
      await this.db.query<{
        key_hash: string;
        id: string;
        handle: string;
        created_at: Date;
      }>(
        `SELECT k.key_hash, a.id, a.handle, a.created_at
         FROM api_keys k JOIN accounts a ON a.id = k.account_id
         WHERE k.key_prefix = $1 AND k.revoked_at IS NULL`,
        [prefix],
      )
    ).rows[0];
    if (row === undefined || !matchesHash(key, row.key_hash)) return undefined;
    return {
      id: row.id,
      handle: row.handle,
      created_at: isoOf(row.created_at),
    };
  }
}
