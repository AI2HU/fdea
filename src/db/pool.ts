import pg from "pg";
import {
  err,
  messageOf,
  ok,
  type FdeaError,
  type Result,
} from "../domain/result.js";

export type Db = pg.Pool;
export type DbClient = pg.PoolClient;

/** Anything that runs a query: the pool or a client inside a transaction. */
export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<pg.QueryResult<R>>;
}

export const createPool = (connectionString: string): Db =>
  new pg.Pool({ connectionString, max: 10 });

/** Unique violation: a constraint the query relies on to detect conflicts. */
export const isUniqueViolation = (cause: unknown): boolean =>
  (cause as { code?: string } | undefined)?.code === "23505";

export const withTransaction = async <T>(
  db: Db,
  work: (client: DbClient) => Promise<T>,
): Promise<T> => {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
};

/** Runs a query and maps a thrown driver error to a storage failure. */
export const guarded = async <T>(
  work: () => Promise<T>,
): Promise<Result<T, FdeaError>> => {
  try {
    return ok(await work());
  } catch (cause) {
    return err({ tag: "storage_failure", message: messageOf(cause) });
  }
};

export const isoOf = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();
