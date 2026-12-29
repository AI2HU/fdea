// The starter kit keeps its SQLite file in ./tmp, named by DB_DATABASE.
const LOCAL_DB_PATH = "app.tmpPath(env.get('DB_DATABASE'))";
const LOCAL_DB_TARGET = "`${process.cwd()}/storage/${env.get('DB_DATABASE')}`";

const APP_IMPORT = "import app from '@adonisjs/core/services/app'\n";

export const localDatabaseConfig = (source: string): string | undefined =>
  source.includes(LOCAL_DB_PATH) && source.includes(APP_IMPORT)
    ? source.replace(LOCAL_DB_PATH, LOCAL_DB_TARGET).replace(APP_IMPORT, "")
    : undefined;

export const cloudDatabaseConfig = (): string => `import env from '#start/env'
import app from '@adonisjs/core/services/app'
import { defineConfig } from '@adonisjs/lucid'

const dbConfig = defineConfig({
  connection: 'pg',

  connections: {
    pg: {
      client: 'pg',
      connection: {
        host: env.get('DB_HOST'),
        port: env.get('DB_PORT'),
        user: env.get('DB_USER'),
        password: env.get('DB_PASSWORD'),
        database: env.get('DB_DATABASE'),
      },
      migrations: {
        naturalSort: true,
        paths: ['database/migrations'],
      },
      schemaGeneration: {
        enabled: true,
        rulesPaths: ['./database/schema_rules.js'],
      },
      debug: app.inDev,
    },
  },
})

export default dbConfig
`;

/** The kit's env schema entry for its SQLite file name. */
const KIT_ENV_SCHEMA = "  // Database\n  DB_DATABASE: Env.schema.string(),\n";

/** Replaces the kit's SQLite entry with the PostgreSQL connection variables. */
export const cloudEnvSchema = (source: string): string | undefined =>
  source.includes(KIT_ENV_SCHEMA)
    ? source.replace(
        KIT_ENV_SCHEMA,
        `  // Database
  DB_HOST: Env.schema.string({ format: 'host' }),
  DB_PORT: Env.schema.number(),
  DB_USER: Env.schema.string(),
  DB_PASSWORD: Env.schema.string.optional(),
  DB_DATABASE: Env.schema.string(),
`,
      )
    : undefined;

const KIT_ENV_COMMENT = "# Database (file name inside ./tmp)\n";
const KIT_ENV_FILE = `${KIT_ENV_COMMENT}DB_DATABASE=db.sqlite3`;
const KIT_ENV_TEST = "DB_DATABASE=test.sqlite3";

/** Replaces the kit's SQLite file name in .env and .env.example with PostgreSQL. */
export const cloudEnvFile = (
  source: string,
  database: string,
): string | undefined =>
  source.includes(KIT_ENV_FILE)
    ? source.replace(
        KIT_ENV_FILE,
        `# Database
DB_HOST=127.0.0.1
DB_PORT=5432
DB_USER=postgres
DB_PASSWORD=
DB_DATABASE=${database}`,
      )
    : undefined;

/** Points the test runner at its own PostgreSQL database, never the development one. */
export const cloudEnvTestFile = (
  source: string,
  database: string,
): string | undefined =>
  source.includes(KIT_ENV_TEST)
    ? source.replace(KIT_ENV_TEST, `DB_DATABASE=${database}_test`)
    : undefined;

/** The SQLite file moves from ./tmp to ./storage on local deployment. */
export const localEnvFile = (source: string): string | undefined =>
  source.includes(KIT_ENV_COMMENT)
    ? source.replace(
        KIT_ENV_COMMENT,
        "# Database (file name inside ./storage)\n",
      )
    : undefined;

// The kit's last metaFiles entry; build copies metaFiles into build/.
const KIT_PUBLIC_META = `    {
      pattern: 'public/**',
      reloadServer: false,
    },
`;

/**
 * Ships storage/.gitkeep with \`node ace build\`, so the production build (and
 * the Docker image made from it) has the directory the SQLite file lives in.
 */
export const localBuildRc = (source: string): string | undefined =>
  source.includes(KIT_PUBLIC_META)
    ? source.replace(
        KIT_PUBLIC_META,
        `${KIT_PUBLIC_META}    {
      pattern: 'storage/.gitkeep',
      reloadServer: false,
    },
`,
      )
    : undefined;

export const gitignoreForLocal = (source: string): string =>
  `${source.endsWith("\n") ? source : `${source}\n`}
# Local database
storage/*
!storage/.gitkeep
`;
