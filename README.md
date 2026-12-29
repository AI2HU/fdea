<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/logo-dark.svg">
    <img src="docs/media/logo-light.svg" alt="FDEA: an octopus printed in black dots with a red rim light, beside the name FDEA" width="480">
  </picture>
</p>

# Forward Deploy Engineering Anything

Give an agent your documentation. FDEA turns it into a tailor-made, production-ready Vue application — [AdonisJS](https://adonisjs.com) fullstack or Astro static — with real data, or as a prototype filled with mock data derived from your documents.

<p align="center">
  <a href="docs/media/fdea-film.mp4?raw=true">
    <img src="docs/media/fdea-film-preview.webp" alt="Preview of the FDEA film: an octopus reads a company's documents and turns them into working software" width="800">
  </a>
  <br>
  <a href="docs/media/fdea-film.mp4?raw=true">Download the film with sound (52 s, 9 MB)</a>
</p>

FDEA is an MCP server and a CLI that share one workflow:

1. **Ingest** URLs, PDF, DOCX, Markdown, HTML, text and images (OCR for images).
2. **Discover value**: your agent submits an opportunity map of evidenced pains; FDEA ranks them from document signals and your priority answers; you pick the build scope. Pass `skip_pain` on `create_project` (`fdea init --skip-pain`) to skip this and build what the sources ask for.
3. **Understand** that slice: the agent submits a process model (actors, entities, steps) for the selected opportunity only. Every element carries a verbatim quote from a source, and FDEA verifies it. What the agent reads in an image cannot be verified, so it is listed for you to check.
4. **Ask** what the documents do not settle. Always asked: opportunity priorities (unless `skip_pain`), _foundation or prototype?_ and the stack. For the fullstack stack also: RBAC, cloud or local, and schema approval.
5. **Fullstack only — validate the database schema** derived from the process model with the user before generating.
6. **Prototype only — mock data**: the agent derives realistic, fictional records for every entity from the context of the sources and submits them; FDEA checks types, enums, references and uniqueness.
7. **Generate** either:
   - **fullstack**: AdonisJS 7 + Vue Inertia with Lucid, auth, optional RBAC, MCP, design tokens, shell; process pages via `UI.md`.
   - **static**: Astro 7 + Vue islands with typed content collections, design tokens, layout; pages via `UI.md`.
     A prototype is generated the same way and ships the mock data (`node ace db:seed`, or JSON under `src/data/`).
8. **Invent the UI**: the agent implements the pages from the contract (`UI.md`).

Nothing optional is added to the process. The foundation encodes the selected opportunity from the documents; anything they leave open is reported as an open question instead of being guessed. Presentation is not constrained by codegen.

## Install

Requires Node.js 24.11+ and npm.

```bash
npm install -g fdea-agents
fdea setup          # shows the plan, then registers the MCP server and the skill
fdea doctor         # checks the toolchain and each agent's registration
```

`fdea setup` supports Cursor, Claude Code, Claude Desktop, Gemini CLI and Windsurf. It only adds or updates its own `fdea` entry, backs up any file it changes, and asks before writing (`--dry-run` shows the plan, `--yes` skips the prompt). Pass `--client <id>` to choose clients.

To register by hand, add this MCP server to your client:

```json
{ "mcpServers": { "fdea": { "command": "fdea", "args": ["mcp"] } } }
```

## Use it from an agent

Ask your agent to build software from your documents. The bundled skill (`skills/forward-deploy-engineering-anything`) walks it through the tools:

| Tool                                    | CLI                       | Purpose                                                                             |
| --------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------- |
| `create_project`                        | `init`                    | Name the software and an empty output directory (`--skip-pain` skips pain analysis) |
| `ingest_source`                         | `ingest`                  | Add a document; `--role design` for brand and UI references                         |
| `list_sources`, `read_source`           | `sources`, `read`         | Read the extracted text, paged                                                      |
| `submit_opportunity_map`                | `submit-opportunities`    | Submit evidenced pains / software opportunities                                     |
| `get_opportunity_ranking`               | `rank-opportunities`      | Explainable ranking from signals and priority answers                               |
| `select_opportunity`                    | `select-opportunity`      | Pin the build scope (required before the process model)                             |
| `submit_process_model`                  | `submit-model`            | Submit actors, entities and steps for the selected opportunity                      |
| `get_process_model`                     | `model`                   | Return the model and its derived questions                                          |
| `list_clarifications`                   | `questions`               | Questions that block generation                                                     |
| `answer_clarifications`                 | `answer`                  | Record the user's answers (`id=answer`)                                             |
| `submit_mock_data`                      | `submit-mock`             | Prototype only: submit mock records derived from the sources                        |
| `set_implementation_directives`         | `directives`              | Fidelity, stack, RBAC, cloud or local                                               |
| `get_design_spec`, `submit_design_spec` | `design`, `submit-design` | Inspect or provide design tokens                                                    |
| `get_database_schema`                   | `schema`                  | Show the derived DB schema (Mermaid ER + tables) for validation                     |
| `approve_database_schema`               | `approve-schema`          | Ask the user to approve the schema (required on the fullstack stack)                |
| `get_access_matrix`                     | `access`                  | With RBAC: show who can do what                                                     |
| `approve_access_matrix`                 | `approve-access`          | With RBAC: ask the user to approve who can do what                                  |
| `generate_application`                  | `generate`                | Generate the application (with mock data for a prototype)                           |
| `project_status`                        | `status`                  | What still blocks generation                                                        |
| `get_implementation_plan`               | `plan`                    | Roadmap the agent follows after generation (also shipped as `ROADMAP.md`)           |

Every CLI command prints JSON. Projects live in `~/.fdea` (override with `FDEA_HOME`).

Approvals come from you, not from the agent. The local server shows you the schema or the permissions through your MCP client (elicitation) and records your answer. If the client cannot show the question, run `fdea approve-schema <project_id>` or `fdea approve-access <project_id>` yourself: they ask in the terminal and refuse to run without one. An approval holds only for what you saw; if the schema or the permissions change, FDEA asks again.

## Cloud server

`fdea serve` runs the same tools as a multi-account MCP server over Streamable HTTP. Models are built remotely; the application is generated in the background and delivered as a zip archive that the agent downloads and finishes locally, guided by `get_implementation_plan` and `ROADMAP.md`. The local `fdea mcp` server is unchanged.

It requires PostgreSQL (accounts, API keys, approval secrets, project state, generation jobs) and an S3 bucket (source text and files, generated archives):

| Variable                    | Purpose                                                        |
| --------------------------- | -------------------------------------------------------------- |
| `DATABASE_URL`              | PostgreSQL connection string (required)                        |
| `S3_ACCESS_KEY_ID`          | S3 credentials (required)                                      |
| `S3_SECRET_ACCESS_KEY`      | S3 credentials (required)                                      |
| `S3_REGION`, `S3_BUCKET`    | Bucket location (required)                                     |
| `S3_ENDPOINT`               | S3-compatible endpoint such as MinIO (optional, path-style)    |
| `FDEA_HOST`, `FDEA_PORT`    | Listen address (default `127.0.0.1:8787`)                      |
| `FDEA_PUBLIC_URL`           | HTTPS address given to users, without `/mcp`                   |
| `FDEA_SIGNED_URL_SECONDS`   | Lifetime of signed download URLs (default `3600`)              |
| `FDEA_GENERATE_CONCURRENCY` | Generations run at once, one per account at a time (default 2) |
| `FDEA_WORK_DIR`             | Parent of ephemeral generation workspaces (default OS temp)    |

Accounts and keys are created by an operator; there is no self-serve sign-up:

```bash
npm run db:migrate
npm run account:create -- --handle acme
npm run account:key-create -- --handle acme      # prints fdea_<prefix>_<secret> once
npm run account:list
npm run account:key-revoke -- --prefix <prefix>
npm run account:approval-secret -- --handle acme # prints fdea_approve_<prefix>_<secret> once
npm run serve -- --host 0.0.0.0 --port 8787      # fdea serve
```

The server refuses to start when PostgreSQL is unreachable or not migrated, or when the bucket is not writable. Only a SHA-256 hash of each key and secret is stored.

The API key goes in the configuration of the agent. The approval secret goes to the person who approves, who enters it on the approval page: never put it in an MCP configuration, a repository or a chat with an agent. An account has one approval secret; issuing another replaces it, though a page already open can still be used for up to 15 minutes.

Agents connect with the key as a bearer token:

```json
{
  "mcpServers": {
    "fdea": {
      "type": "http",
      "url": "https://fdea.example.com/mcp",
      "headers": { "Authorization": "Bearer fdea_<prefix>_<secret>" }
    }
  }
}
```

What differs from the local server:

- `create_project` takes no `out_dir`.
- `ingest_source` accepts `url` or `inline` (base64 for files), not `path`. URLs must resolve to public addresses.
- Approvals happen on a page of the server, never in the MCP client: a client that holds the API key could answer for you. The agent gives you a link; you open it, enter your approval secret, read the schema or the permissions, and approve or reject. Behind a proxy, set `FDEA_PUBLIC_URL` to the HTTPS address users reach, such as `https://fdea.example.com`: without it, the link uses the address the server sees, which may be wrong or unencrypted, and the server logs a warning when secrets would travel over plain HTTP.
- An open approval page is tied to the process that served it. Run a single process, or route each browser to the same one; after a restart, enter the secret again.
- `list_sources` returns signed `media_url`s for stored images instead of `stored_path`.
- `generate_application` queues a job and returns its `job_id`. `project_status` reports `generation_job` and, once it succeeded, a signed `artifact_url` for the zip (no `node_modules`; run `npm ci`).
- A job left running by a restart is marked failed; call `generate_application` again.

## Design

Design tokens come from sources ingested with the design role (CSS custom properties, theme color, fonts, radius, image palette), or from tokens the agent submits after looking at an image. With no design source, the shadcn default is used.

## What is generated

- **Fullstack**: data layer, HTTP, auth, optional RBAC, design tokens, login/error shell, shadcn-style primitives, typed stub pages (props only, no UI) so the foundation typechecks, and `UI.md` describing the process pages the agent must build in their place.
- **Cloud** applications use PostgreSQL through `DB_*` variables. **Local** applications use a SQLite file under `storage/`.
- Fullstack foundations always use **Amazon SES** for mail (`SES_*`) and **Amazon S3** for file storage (`S3_*`).
- **With RBAC**, each actor becomes a role and each operation a permission (`entity.operation`). A seeder creates roles and permissions; policies guard every action. The agent UI should hide what a user cannot do.
- **AI-native MCP** at `/mcp`: one tool per process operation. Agents authenticate with a bearer access token (`node ace mcp:token`). When RBAC is on, tools call the same Bouncer policies as the UI.
- State changes in the process become transition actions guarded by the allowed source states; the state field is set by the server, not by free-form edits.
- Sign-up is closed. Users are created with `node ace user:create`.
- The generator checks the foundation: a TypeScript check and a production build. Results, `ui_backlog`, and known limitations are returned by `generate_application`.
- Generation on the fullstack stack is blocked until the user approves the current database schema and, with RBAC, who can do what.
- A prototype is the same application with mock data only; generation is blocked until valid mock data is submitted.

Known limitations are reported with each generation: process UI is agent-owned, the foundation shell is light-themed, fonts are referenced by name, and PostgreSQL is not exercised during generation.

## Development

```bash
npm ci
npm run build      # compile to dist/
npm run check      # typecheck, lint, tests
```

Generation needs network access to the npm registry and GitHub, because it scaffolds with the official AdonisJS starter kit.

## License

MIT
