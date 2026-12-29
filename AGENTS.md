# Repository Guidelines

## Product

Forward Deploy Engineering Anything (FDEA) is an MCP server and CLI that ingest documentation, rank evidence-backed software opportunities, build a verified process model for the opportunity the user selects, ask what the documents leave open, and generate a **Vue** artifact: a fullstack AdonisJS 7 application or a static Astro 7 website. Process UI is built by the agent after generation, not by codegen. Both adapters call the same application service, so behavior must never diverge between them.

- Discover value before modeling: opportunity map → priority clarifications → ranked list → selected scope → process model. A project created with `skip_pain` skips that path and models what the sources ask to build.
- Never invent optional features or ROI. What the documents do not settle is an `unknown` or a clarification.
- Fidelity is always asked: `foundation` (production, real data only) or `prototype` (the same production-ready application filled with mock data). FDEA never prescribes how a prototype is built: no galleries, approaches or lighter scaffolds.
- A prototype's mock data is derived from the context of the sources by the agent and submitted with `submit_mock_data`; FDEA validates it against the process model (types, enums, references, uniqueness) and generation is blocked until it is valid.
- The stack is always asked: `fullstack` (AdonisJS + Vue) or `static` (Astro + Vue islands).
- For the fullstack stack: RBAC, MCP and cloud-or-local are always asked, never defaulted; the derived database schema must be approved before generation. With RBAC, the step-derived access matrix (who can do what, one role per actor) must also be approved; changing it means changing step actors in the process model. Approvals come from the user, through the `UserChannel` port (MCP elicitation or a terminal) locally and only through the approval page on the cloud server, never from a tool argument, and hold only for the digest of the content shown. Static sites have no database, so none of these apply.
- Fullstack codegen emits data, HTTP, auth, MCP (only when asked for), Amazon SES mail (`SES_*`), Amazon S3 storage (`S3_*`), design tokens, a thin Vue shell and one typed stub per process page (the props its controller passes, no UI, marked `FDEA stub page`) so the foundation typechecks; `UI.md` / `ui_backlog` list the Inertia pages the agent must invent in place of the stubs.
- After generation, the agent writes and shows a multi-step implementation plan from `UI.md` before writing any process UI code; `UI.md` states this as its first rule.
- Static codegen emits typed content collections (JSON under `src/data/`), design tokens, a layout and Vue primitives; `UI.md` / `ui_backlog` list the Astro pages the agent must invent and the process writes a static site cannot perform.
- Prototype codegen is the same as above plus the mock data: a `database/seeders/mock_data_seeder.ts` (fullstack, loaded by `node ace db:seed`) or records in `src/data/*.json` (static).
- Generated fullstack applications with MCP on are AI-native: they expose an MCP server whose tools reuse the same RBAC permissions as the UI.
- Every opportunity and process-model element carries a verbatim quote that is verified against the stored source text. Observations of images cannot be verified: they are accepted and always listed for the user as `unverified_evidence`.
- Two deliveries share one service: the local stdio server (`fdea mcp`, projects on disk, generation into `out_dir`) and the cloud server (`fdea serve`, Streamable HTTP with per-account API keys, PostgreSQL + S3, asynchronous generation delivered as a zip). `get_implementation_plan` (and `ROADMAP.md` in every generated application) drives the agent after generation in both.

## Architecture

Dependencies flow inward: `contracts` and `domain`, then `process` and `design`, then `application`, then adapters (`cli.ts`, `server/`) and composition.

- `src/contracts/`: Zod schemas for the opportunity map, process model, project state and tool inputs. Tool descriptions live next to them.
- `src/process/`: opportunity ranking, naming, integrity validation, mock-data validation and seed ordering, completeness gaps, derived clarifications, and access derivation (`access.ts`: permission slugs and role grants shared by the access matrix and codegen).
- `src/ingestion/`: one extractor per source kind. OCR sits behind the `OcrPort`.
- `src/design/`: color helpers and design-token resolution (agent-provided, then inferred from design sources, then the shadcn default).
- `src/application/`: `FdeaService` workflows and its ports (`ProjectStore`, `ApplicationGenerator`, and for cloud delivery `GenerationQueue` and `ArtifactPackager`); `roadmap.ts` builds the implementation plan and `ROADMAP.md`. `callTool` validates input and is the single entry for CLI and MCP.
- `src/codegen/`: `StackGenerator` routes generation by stack; `workspace.ts`, `runner.ts`, `toolchain.ts` and `files.ts` are shared by both generators.
- `src/codegen/adonis/`: the fullstack Adonis + Vue generator. `plan.ts` derives transitions once and takes permissions and roles from `process/access.ts`; `emit*.ts` are pure functions returning files (`emitUi.ts` writes the agent contract, `emitMock.ts` the mock-data seeder); `mailDrive.ts` configures SES mail and S3 drive; `AdonisGenerator.ts` scaffolds `--kit=vue`, then emits the application through an injectable `CommandRunner`.
- `src/codegen/astro/`: the static Astro + Vue generator. `kit.ts` patches the minimal starter; `emitSite.ts` reuses the Adonis plan, theme CSS and Vue primitives, and writes the mock records when present.
- `src/store/`: `DiskProjectStore` (local, atomic writes) and `CloudProjectStore` (state as JSONB in PostgreSQL, bytes in S3, scoped to one account).
- `src/db/`, `src/storage/`, `src/accounts/`: PostgreSQL pool and migrations, the `BlobStore` port with its S3 adapter, API keys and approval secrets (only SHA-256 hashes are stored). Agents hold the API key; the approval secret belongs to the person, and neither works in place of the other.
- `src/server/elicitation.ts` and `src/terminalUser.ts` are the two `UserChannel` adapters that ask, for the local server and the CLI. The cloud server never uses elicitation: whoever holds the API key can fake a client that answers it. Its `UserChannel` in `src/server/approvalPage.ts` only returns a link to the approval page, served by the same file. The page opens with the approval secret of the account, never the API key, and calls `describeApproval` and `decideApproval`, which no tool exposes.
- `src/cloud/`: cloud configuration, generation jobs (one running per account), the in-process generate worker, the zip packager, and the `serve`, `db` and `account` commands. `src/server/http.ts` is the authenticated HTTP MCP endpoint.
- `src/setup/`: `fdea setup` and `fdea doctor`.

Parse unknown input at the boundary and model expected failures with `Result` and the tagged `FdeaError`. Keep identity values (ids, table names) separate from display labels. Remove superseded code instead of keeping aliases.

## Generated application rules

- Emitters follow the output of the real AdonisJS 7 Vue starter kit and the Astro 7 `minimal` template; verify changes by generating an application, not only by unit tests. A generated application, prototype or not, must pass `npm run typecheck` and its production build (`node ace build` or `astro build`) before process UI exists.
- Static typechecking runs `astro check && vue-tsc --noEmit`: `astro check` does not check `.vue` files.
- Treat the starter kit as input: patch it with exact-marker replacements that fail loudly when the kit changes shape.
- Do not use the shadcn CLI; foundation UI primitives are emitted directly so generation is deterministic.
- Process screens are agent-owned: codegen emits only typed stub pages (props, no process UI); do not reintroduce entity page codegen. Keep controllers (or content collections) and `UI.md` aligned on page names and props.

## Development

Use [.nvmrc](.nvmrc) and `package.json#packageManager`.

- `npm ci`, `npm run build`, `npm run check` (typecheck, lint, tests), `npm run format`.
- Generation tests that scaffold a real application need network access and take minutes; keep them out of the default test run.
- `tests/cloud.pg.test.ts` runs only with `FDEA_TEST_DATABASE_URL` set to a disposable PostgreSQL database (it drops its tables); CI sets it.
- `npm run smoke` generates and drives real applications; CI runs only `fullstack-prototype-rbac-mcp-local`. Select combos with `FDEA_SMOKE_ONLY`.

Never commit credentials, generated applications, `dist/` or `node_modules/`. Use Conventional Commit subjects and PR titles.
