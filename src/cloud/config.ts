import { z } from "zod";
import type { S3Config } from "../storage/S3BlobStore.js";

export interface CloudConfig {
  readonly databaseUrl: string;
  readonly s3: S3Config;
  readonly host: string;
  readonly port: number;
  /** Where users reach this server, without a trailing slash. */
  readonly publicUrl: string | undefined;
  readonly signedUrlSeconds: number;
  readonly generateConcurrency: number;
  /** Parent of ephemeral generation workspaces (defaults to the OS temp dir). */
  readonly workRoot: string | undefined;
}

const present = z.string().trim().min(1);
const optional = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value === "" ? undefined : value));

const integer = (fallback: number, min: number, max: number) =>
  z
    .string()
    .trim()
    .optional()
    .transform((value) =>
      value === undefined || value === "" ? fallback : Number(value),
    )
    .pipe(z.number().int().min(min).max(max));

/** Paths are appended to it. */
const isBaseUrl = (value: string): boolean => {
  const { pathname, username, password } = new URL(value);
  return (
    !/[?#]/.test(value) &&
    username + password === "" &&
    !pathname.endsWith("/mcp")
  );
};

const CloudEnv = z.object({
  DATABASE_URL: present,
  S3_ACCESS_KEY_ID: present,
  S3_SECRET_ACCESS_KEY: present,
  S3_REGION: present,
  S3_BUCKET: present,
  S3_ENDPOINT: optional.pipe(z.string().url().optional()),
  FDEA_HOST: optional,
  FDEA_PORT: integer(8787, 1, 65_535),
  FDEA_PUBLIC_URL: optional
    .pipe(z.url({ protocol: /^https?$/ }).optional())
    .transform((value) => value?.replace(/\/+$/, ""))
    .refine((value) => value === undefined || isBaseUrl(value), {
      message:
        "give the base address of the server, without /mcp, a query, a fragment or credentials",
    }),
  FDEA_SIGNED_URL_SECONDS: integer(3600, 60, 7 * 24 * 3600),
  FDEA_GENERATE_CONCURRENCY: integer(2, 1, 32),
  FDEA_WORK_DIR: optional,
});

const issuesOf = (error: z.ZodError): string[] =>
  error.issues.map(
    (issue) => `${issue.path.join(".") || "(env)"}: ${issue.message}`,
  );

export type ConfigResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly string[] };

/** DATABASE_URL alone: enough for migrations and account administration. */
export const readDatabaseUrl = (
  env: NodeJS.ProcessEnv,
): ConfigResult<string> => {
  const parsed = present.safeParse(env["DATABASE_URL"]);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : {
        ok: false,
        issues: ["DATABASE_URL: required (postgres://user:pass@host:5432/db)"],
      };
};

/** Everything `fdea serve` needs. PostgreSQL and S3 are both required. */
export const readCloudConfig = (
  env: NodeJS.ProcessEnv,
  overrides: {
    readonly host?: string | undefined;
    readonly port?: number | undefined;
  } = {},
): ConfigResult<CloudConfig> => {
  const parsed = CloudEnv.safeParse(env);
  if (!parsed.success) return { ok: false, issues: issuesOf(parsed.error) };
  const value = parsed.data;
  return {
    ok: true,
    value: {
      databaseUrl: value.DATABASE_URL,
      s3: {
        accessKeyId: value.S3_ACCESS_KEY_ID,
        secretAccessKey: value.S3_SECRET_ACCESS_KEY,
        region: value.S3_REGION,
        bucket: value.S3_BUCKET,
        endpoint: value.S3_ENDPOINT,
      },
      host: overrides.host ?? value.FDEA_HOST ?? "127.0.0.1",
      port: overrides.port ?? value.FDEA_PORT,
      publicUrl: value.FDEA_PUBLIC_URL,
      signedUrlSeconds: value.FDEA_SIGNED_URL_SECONDS,
      generateConcurrency: value.FDEA_GENERATE_CONCURRENCY,
      workRoot: value.FDEA_WORK_DIR,
    },
  };
};
