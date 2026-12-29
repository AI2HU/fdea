---
name: forward-deploy-engineering-anything
description: Turn process documentation (URLs, PDF, DOCX, images, text) into a tailor-made Vue application (fullstack AdonisJS or static Astro website), with real data or with mock data as a prototype, using FDEA. Use when the user wants software, a website or a prototype built from documents that describe a process, form, workflow or business operation.
---

# Forward Deploy Engineering Anything

FDEA ingests documentation, ranks the most valuable software opportunities in those documents, builds a process model for the opportunity the user selects, asks what the documents leave open, and generates a **Vue** artifact: a fullstack AdonisJS 7 application or a static Astro 7 website. When the user asks to skip pain analysis, create the project with `skip_pain`: the sources are the specification and are applied as asked. Use the `fdea` MCP tools; every tool has an equivalent `fdea <command>` CLI command with JSON output.

## Fidelity and stack

Ask `directive:fidelity` and then `directive:stack` before generating. A prototype is the same production-ready application as a foundation; the only difference is that its data is mock data you derive from the sources.

| Stack       | Output                                                                                                                                                         | Gates                                                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `fullstack` | Production Adonis + Vue foundation (Lucid, auth, optional RBAC, optional MCP, SES mail, S3 storage, design tokens, shell). Process pages via `UI.md`.          | RBAC, MCP, deployment, schema approval, access approval (RBAC only) |
| `static`    | Static Astro + Vue website: typed content collections (JSON in `src/data/`), design tokens, layout, Vue primitives. Pages via `UI.md`. No server, auth or MCP. | Stack only                                                          |

| Fidelity     | Data                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `foundation` | Real data only; no records are invented.                                                                                   |
| `prototype`  | Mock data you submit with `submit_mock_data`: seeded by `node ace db:seed` (fullstack) or written to `src/data/` (static). |

A static site cannot persist writes. When the process needs users to create, update or approve records, explain that to the user while asking `directive:stack`; `UI.md` lists the writes a static site cannot perform.

## Workflow

1. `create_project` with a name and an empty output directory. Pass `skip_pain: true` only when the user asks to skip pain analysis and build what the input asks for (CLI: `fdea init <name> --out <dir> --skip-pain`).
2. `ingest_source` for every document. Use `role: "design"` for brand or UI references (a website, a style guide, a screenshot). Check `limitations` in the result and `list_sources`.
3. `read_source` for every process source until you have read all of it. Images are stored on disk; open the stored image yourself when OCR text is thin.
4. Unless the project has `skip_pain`, `submit_opportunity_map` with the valuable pains grounded in the documents (do this **before** any process model):
   - Each opportunity needs `pain`, `friction_kind`, `affected_actor_labels`, `software_hypothesis`, document `signals` (`none|weak|stated` only — never invent ROI), `confidence` (`stated` or `inferred`), and verbatim `evidence`.
   - Prefer pains with workarounds, re-entry, stalled handoffs, errors, compliance risk or explicit frequency. Put thin guesses as `inferred`, not as top picks.
5. Unless the project has `skip_pain`, `list_clarifications` and ask every `value:priority:*` question (`high|medium|low|defer`). Never answer for the user.
6. Unless the project has `skip_pain`, `get_opportunity_ranking`, show `summary` to the user, then `select_opportunity` with their choice. Do not submit a process model until scope is selected. A new opportunity map clears the selection.
7. `submit_process_model` for **only** the selected opportunity (with `skip_pain`, for the process the sources ask to build — the whole requested scope, not a ranked pain):
   - `actors`, `entities` (typed fields, `references` for many-to-one), `steps` (who does what: `list|view|create|update|delete|transition`).
   - Every element needs `evidence` with a verbatim quote and its `source_id`: one continuous passage in whole words, not a letter or a filler word. For images, quote the text in the image, or a short observation of what it shows.
   - Results list `unverified_evidence`: observations of images that FDEA accepts but cannot check. Show each one to the user with its image, and resubmit with corrections when they say it is wrong. Never present them as verified.
   - Anything the documents leave open, or that is out of the selected scope, goes in `unknowns`. Do not invent optional features, fields, roles or steps.
8. `list_clarifications` and ask the user each remaining open question. Never answer for them. Always asked:
   - `directive:fidelity`: `foundation` or `prototype`
   - `directive:stack` (`fullstack` / `static`)
   - When fullstack: `directive:rbac`, `directive:mcp` (should agents operate the process through an MCP server?), `directive:deployment` (`cloud` / `local`), `directive:schema`
   - When fullstack with RBAC: `directive:access` (who can do what)
9. `answer_clarifications` with the user's answers. Answers to process questions require you to correct the sources or resubmit the model with `submit_process_model`. Scope uses `select_opportunity`, schema approval `approve_database_schema` and access approval `approve_access_matrix`, not `answer_clarifications`.
10. **Fullstack only:** `get_database_schema`, show `schema.summary` to the user, then `approve_database_schema`: FDEA asks the user itself and records their answer. You cannot approve for them. On `approval_pending`, follow the message; when it gives a terminal command or a link, the user runs or opens it, not you. Never ask for their approval secret or look for it. Any change to the schema (a new process model, RBAC turned on or off) voids the approval. Static sites skip schema tools.
    - **With RBAC:** `get_access_matrix`, show `access.summary` (each role and what it may do) to the user, and ask role by role whether each one should have exactly these permissions. When the user wants a change, change the actors of the affected steps, resubmit the process model, and ask again. Then `approve_access_matrix`, which asks the user in the same way. A new process model voids the approval.
11. `get_design_spec`. If no design source gave tokens and you can derive them from a design image or page, call `submit_design_spec`. Otherwise the shadcn default is used.
12. **Prototype only:** `submit_mock_data` with realistic records for every entity, derived from the context of the sources: their vocabulary, names, places, currencies, volumes, languages and states. Fictional only, never real personal data. FDEA checks types, enums, references and uniqueness. It stays valid across a new process model only while it still validates.
13. `generate_application`. It refuses until every blocker is resolved; `project_status` lists them. On the cloud server it queues a job: poll `project_status` until `generation_job.status` is `succeeded`, then download the zip from `artifact_url` and unzip it into an empty local directory (see [Cloud server](#cloud-server)).
14. **Plan before any code.** Call `get_implementation_plan` (or read `ROADMAP.md` in the application) and follow its `steps` and `acceptance`. Read `UI.md` and `ui_backlog`, then write a multi-step implementation plan: shared layout and navigation, then each backlog page with its route, props and mutations (and, with RBAC, the permission each page and action checks), then verification. Show the plan to the user before writing any code; implement it step by step afterwards.
15. **Build the UI yourself** in the generated app directory, following that plan:
    - **Fullstack:** Each backlog page already exists under `inertia/pages/*.vue` as a typed stub (marked `FDEA stub page`, props only). Replace every stub with the real page, wired to the documented routes, keeping its props in step with the controller. Keep login and error pages working. When RBAC is on, use `useCan` / shared `permissions`. Finish with `npm run typecheck` and `node ace build`.
    - **Static:** Implement every backlog page under `src/pages/*.astro` with `getCollection` / `getEntry` (dynamic pages export `getStaticPaths`). Use Vue components with `client:*` only for interactive islands. Do not invent records in `src/data/` beyond the submitted mock data. Finish with `npm run typecheck` and `npm run build`.

## After generation

Report `verification.typecheck`, that every backlog page exists, your own checks, the `limitations`, and the output directory. Tell the user to run the setup commands from the generated `README.md`.

When `mcp` is on, the fullstack application is AI-native: it exposes `/mcp` with process tools. Create an access token with `node ace mcp:token`. When RBAC is on, every tool checks the same Bouncer permissions as the UI. When `mcp` is off, there is no `/mcp` endpoint.

## Cloud server

When FDEA is connected over HTTP (a remote URL with a bearer API key), the workflow is the same with these differences:

- `create_project` takes no `out_dir`; the application is delivered as a zip archive.
- `ingest_source` cannot read local paths. Send files as `inline` with `base64` and `media_type`, or pass a public `url`.
- `approve_database_schema` and `approve_access_matrix` always return `approval_pending` with a link. Give the link to the user, wait until they say they have decided, then read `schema_approval` and `access_approval` in `project_status`: `pending`, `approved` or `rejected`. After a rejection, ask what is wrong and correct the model.
- `list_sources` returns a signed `media_url` for stored images; open it to view the image.
- `generate_application` returns a `job_id` immediately. Poll `project_status` (`generation_job`) until it is `succeeded` or `failed`. A failed job reports `error`; fix the cause and call it again.
- Download `artifact_url` (signed and short-lived; call `project_status` or `get_implementation_plan` again for a fresh one), unzip it locally, run `npm ci`, then follow `get_implementation_plan` step by step. All UI work happens locally.

## Skip pain analysis

When the user asks to skip pain analysis, create the project with `skip_pain: true`. The sources are the specification: ingest and read every source, then `submit_process_model` for everything they ask to build, as asked. Do not call `submit_opportunity_map`, `get_opportunity_ranking`, or `select_opportunity`. Priority and scope questions are not asked. Evidence, unknowns, fidelity, stack, and schema rules still apply. Do not invent features the sources omit. For a prototype, find the mock data in the context of the sources.

## Rules

- Discover value first: opportunity map → user ranking answers → selected scope → process model. Do not jump straight to entities for everything the documents mention. With `skip_pain`, model what the sources ask to build and skip the opportunity map.
- Observations come from the documents; label inferences as such and put gaps in `unknowns`.
- Ask, do not assume, on fidelity, stack, opportunity priority, RBAC, MCP, who can do what and cloud vs local (RBAC, MCP, access and deployment only for the fullstack stack).
- Always write and show a multi-step implementation plan before writing any application code.
- Do not invent process features the documents omit; UI presentation is free, process scope is not. Mock data is the only thing a prototype invents, and it stays fictional.
- Do not edit generated files to work around a model problem; fix the model and regenerate into a new empty directory.
- Frontend is Vue (Inertia for fullstack, Astro islands for static), not React.
- Generation needs Node.js 24.11+, npm and network access to the npm registry and GitHub.
