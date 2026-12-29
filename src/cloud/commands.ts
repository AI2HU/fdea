import type { FdeaService } from "../application/FdeaService.js";
import {
  AccountError,
  AccountRepository,
} from "../accounts/AccountRepository.js";
import { createCloudService, createGenerator } from "../composition.js";
import { migrate, pendingMigrations } from "../db/migrations.js";
import { createPool, type Db } from "../db/pool.js";
import { messageOf } from "../domain/result.js";
import { TesseractOcr } from "../ingestion/index.js";
import { startHttpMcpServer } from "../server/http.js";
import { S3BlobStore } from "../storage/S3BlobStore.js";
import { readCloudConfig, readDatabaseUrl } from "./config.js";
import { JobLedger } from "./GenerationJobs.js";
import { GenerateWorker } from "./GenerateWorker.js";

export interface CommandIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const print = (io: CommandIo, value: unknown): void =>
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);

const fail = (
  io: CommandIo,
  message: string,
  issues: readonly string[] = [],
): number => {
  io.stderr(
    `${JSON.stringify({ error: { message, ...(issues.length > 0 ? { issues } : {}) } }, null, 2)}\n`,
  );
  return 1;
};

/** Runs work against DATABASE_URL and closes the pool. */
const withDatabase = async (
  env: NodeJS.ProcessEnv,
  io: CommandIo,
  work: (db: Db) => Promise<number>,
): Promise<number> => {
  const url = readDatabaseUrl(env);
  if (!url.ok) return fail(io, "The database is not configured.", url.issues);
  const db = createPool(url.value);
  try {
    return await work(db);
  } catch (cause) {
    return cause instanceof AccountError
      ? fail(io, cause.message)
      : fail(io, `Database error: ${messageOf(cause)}`);
  } finally {
    await db.end();
  }
};

const requireMigrated = async (db: Db, io: CommandIo): Promise<boolean> => {
  const pending = await pendingMigrations(db);
  if (pending.length === 0) return true;
  fail(
    io,
    "The database has pending migrations. Run `npm run db:migrate` (fdea db migrate).",
    pending,
  );
  return false;
};

export const runDbMigrate = (
  env: NodeJS.ProcessEnv,
  io: CommandIo,
): Promise<number> =>
  withDatabase(env, io, async (db) => {
    print(io, { applied: await migrate(db) });
    return 0;
  });

export type AccountCommand =
  | { readonly kind: "create"; readonly handle: string }
  | { readonly kind: "list" }
  | { readonly kind: "key-create"; readonly handle: string }
  | { readonly kind: "key-revoke"; readonly prefix: string }
  | { readonly kind: "approval-secret"; readonly handle: string };

export const runAccountCommand = (
  command: AccountCommand,
  env: NodeJS.ProcessEnv,
  io: CommandIo,
): Promise<number> =>
  withDatabase(env, io, async (db) => {
    if (!(await requireMigrated(db, io))) return 1;
    const accounts = new AccountRepository(db);
    switch (command.kind) {
      case "create":
        print(io, { account: await accounts.create(command.handle) });
        return 0;
      case "list":
        print(io, { accounts: await accounts.list() });
        return 0;
      case "key-create": {
        const created = await accounts.createKey(command.handle);
        print(io, {
          ...created,
          note: "Store this key now: only its hash is kept and it cannot be shown again.",
        });
        return 0;
      }
      case "key-revoke":
        print(io, { revoked: await accounts.revokeKey(command.prefix) });
        return 0;
      case "approval-secret": {
        const created = await accounts.createApprovalSecret(command.handle);
        print(io, {
          ...created,
          note: "Give this secret to the person who approves, never to an agent. Only its hash is kept, it cannot be shown again, and any earlier secret of the account no longer works.",
        });
        return 0;
      }
    }
  });

/**
 * Starts the cloud MCP server and its generate worker, and resolves with the
 * exit code once SIGINT or SIGTERM stops them. Refuses to start without a
 * migrated PostgreSQL database and a writable S3 bucket.
 */
export const runServe = async (
  options: {
    readonly host?: string | undefined;
    readonly port?: number | undefined;
  },
  env: NodeJS.ProcessEnv,
  io: CommandIo,
): Promise<number> => {
  const config = readCloudConfig(env, options);
  if (!config.ok) {
    return fail(io, "The cloud server needs PostgreSQL and S3.", config.issues);
  }
  const { value } = config;
  const log = (message: string): void =>
    io.stderr(`${new Date().toISOString()} ${message}\n`);

  const db = createPool(value.databaseUrl);
  try {
    await db.query("SELECT 1");
    if (!(await requireMigrated(db, io))) {
      await db.end();
      return 1;
    }
  } catch (cause) {
    await db.end();
    return fail(io, `PostgreSQL is unreachable: ${messageOf(cause)}`);
  }
  const blobs = new S3BlobStore(value.s3);
  try {
    await blobs.probe();
  } catch (cause) {
    await db.end();
    return fail(
      io,
      `The S3 bucket ${value.s3.bucket} is not writable: ${messageOf(cause)}`,
    );
  }

  const accounts = new AccountRepository(db);
  const generator = createGenerator();
  const ocr = new TesseractOcr();
  const services = new Map<string, FdeaService>();
  let worker: GenerateWorker | undefined;
  // One service per account so its project locks are shared across requests.
  const serviceFor = (accountId: string): FdeaService => {
    let service = services.get(accountId);
    if (service === undefined) {
      service = createCloudService({
        db,
        blobs,
        accountId,
        signedUrlSeconds: value.signedUrlSeconds,
        generator,
        ocr,
        notifyWorker: () => worker?.notify(),
      });
      services.set(accountId, service);
    }
    return service;
  };
  worker = new GenerateWorker({
    ledger: new JobLedger(db),
    serviceFor,
    concurrency: value.generateConcurrency,
    pollMs: 5_000,
    ...(value.workRoot === undefined ? {} : { workRoot: value.workRoot }),
    log,
  });

  let http: Awaited<ReturnType<typeof startHttpMcpServer>>;
  try {
    http = await startHttpMcpServer({
      host: value.host,
      port: value.port,
      authenticate: (apiKey) => accounts.resolve(apiKey),
      authenticateApprover: (secret) => accounts.resolveApprover(secret),
      serviceFor,
      publicUrl: value.publicUrl,
      log,
    });
  } catch (cause) {
    await db.end();
    return fail(
      io,
      `Cannot listen on ${value.host}:${value.port}: ${messageOf(cause)}`,
    );
  }
  await worker.start();
  log(`FDEA cloud MCP listening on ${http.url}`);

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  log(
    "Shutting down: no new requests or jobs; waiting for running generations.",
  );
  await http.close();
  await worker.stop();
  await db.end();
  return 0;
};
