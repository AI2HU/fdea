import {
  STUB_PAGE_MARKER,
  type UiBacklogItem,
} from "../../contracts/project.js";
import { referenceOptionsName } from "./emitData.js";
import { file, type GeneratedFile } from "../files.js";
import { crudPermission } from "../../process/access.js";
import {
  attribute,
  createFields,
  labelOf,
  updateFields,
  type EntityPlan,
  type GenerationPlan,
} from "./plan.js";

export interface UiPageBacklogItem {
  readonly page: string;
  readonly route: string;
  readonly purpose: string;
  readonly props: readonly string[];
  readonly permission: string | undefined;
}

const optionProps = (plan: EntityPlan): string[] => {
  const seen = new Set<string>();
  const props: string[] = [];
  for (const { field } of plan.references) {
    const name = referenceOptionsName(field);
    if (seen.has(name)) continue;
    seen.add(name);
    props.push(`${name}: { id: number | string; label: string }[]`);
  }
  return props;
};

const fieldLines = (fields: ReturnType<typeof createFields>): string =>
  fields.length === 0
    ? "_none (server sets managed values)_"
    : fields
        .map(
          (field) =>
            `- \`${attribute(field)}\` (${field.type}${field.required ? ", required" : ""}): ${labelOf(field)}`,
        )
        .join("\n");

/** The backlog as returned in ui_backlog and by ApplicationGenerator.backlog. */
export const backlogItems = (
  items: readonly UiPageBacklogItem[],
): UiBacklogItem[] =>
  items.map((item) => ({
    page: item.page,
    route: item.route,
    purpose: item.purpose,
    props: [...item.props],
    ...(item.permission === undefined ? {} : { permission: item.permission }),
  }));

export const uiBacklog = (plan: GenerationPlan): UiPageBacklogItem[] => {
  const items: UiPageBacklogItem[] = [];
  for (const entity of plan.entities) {
    const { names } = entity;
    if (entity.crud.has("list")) {
      items.push({
        page: `${names.pageDir}/index`,
        route: `${names.routeName}.index`,
        purpose: `List ${names.pluralLabel}`,
        props: [`${names.pluralVar}: Data.${names.model}[]`],
        permission: crudPermission(entity.entity.id, "list"),
      });
    }
    if (entity.crud.has("create")) {
      items.push({
        page: `${names.pageDir}/create`,
        route: `${names.routeName}.create`,
        purpose: `Create ${names.label}`,
        props: optionProps(entity),
        permission: crudPermission(entity.entity.id, "create"),
      });
    }
    if (entity.crud.has("view")) {
      items.push({
        page: `${names.pageDir}/show`,
        route: `${names.routeName}.show`,
        purpose: `View ${names.label}`,
        props: [`${names.singularVar}: Data.${names.model}`],
        permission: crudPermission(entity.entity.id, "view"),
      });
    }
    if (entity.crud.has("update")) {
      items.push({
        page: `${names.pageDir}/edit`,
        route: `${names.routeName}.edit`,
        purpose: `Edit ${names.label}`,
        props: [
          `${names.singularVar}: Data.${names.model}`,
          ...optionProps(entity),
        ],
        permission: crudPermission(entity.entity.id, "update"),
      });
    }
  }
  return items;
};

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/**
 * One placeholder per backlog page, declaring exactly the props its controller
 * passes, so the page registry knows every rendered page and the foundation
 * typechecks before process UI exists. No process UI: the agent replaces it.
 */
export const stubPageFiles = (plan: GenerationPlan): GeneratedFile[] =>
  uiBacklog(plan).map((item) => {
    const imports = [
      ...(item.props.some((prop) => prop.includes("Data."))
        ? ["import type { Data } from '@generated/data'"]
        : []),
      "import AppLayout from '~/layouts/app.vue'",
      "import PageHeader from '~/components/page_header.vue'",
    ];
    const props =
      item.props.length === 0
        ? ""
        : `\ndefineProps<{\n${item.props.map((prop) => `  ${prop}`).join("\n")}\n}>()\n`;
    return file(
      `inertia/pages/${item.page}.vue`,
      `<!-- ${STUB_PAGE_MARKER}: replace it with the process UI described in UI.md. Keep the props in step with the controller. -->
<script setup lang="ts">
${imports.join("\n")}
${props}</script>

<template>
  <AppLayout>
    <PageHeader
      title="${escapeHtml(item.purpose)}"
      description="Not built yet: this page is described in UI.md."
    />
  </AppLayout>
</template>
`,
    );
  });

const entitySection = (plan: EntityPlan, mcp: boolean): string => {
  const { names } = plan;
  const pages = uiBacklog({
    entities: [plan],
    permissions: [],
    roles: [],
  });
  const pageBlock =
    pages.length === 0
      ? `_No Inertia pages (mutations only via ${mcp ? "MCP or " : ""}transitions on other entities)._`
      : pages
          .map(
            (item) => `### \`inertia/pages/${item.page}.vue\`

- Route name: \`${item.route}\`
- Purpose: ${item.purpose}
- Permission: ${item.permission === undefined ? "_none_" : `\`${item.permission}\``}
- Props: ${item.props.length === 0 ? "_none_" : item.props.map((prop) => `\`${prop}\``).join(", ")}
`,
          )
          .join("\n");

  const mutations: string[] = [];
  if (plan.crud.has("create")) {
    mutations.push(
      `- Create: \`Form\` → \`${names.routeName}.store\` (POST). Fields:\n${fieldLines(createFields(plan))}`,
    );
  }
  if (plan.crud.has("update")) {
    mutations.push(
      `- Update: \`Form\` → \`${names.routeName}.update\` with \`{ id }\` (PUT). Fields:\n${fieldLines(updateFields(plan))}`,
    );
  }
  if (plan.crud.has("delete")) {
    mutations.push(
      `- Delete: \`Form\` → \`${names.routeName}.destroy\` with \`{ id }\` (DELETE). Permission: \`${crudPermission(plan.entity.id, "delete")}\``,
    );
  }
  for (const transition of plan.transitions) {
    mutations.push(
      `- ${transition.label}: \`Form\` → \`${transition.routeName}\` with \`{ id }\` (POST). Permission: \`${transition.permission}\`${
        transition.from === undefined
          ? ""
          : `. Allowed when \`${transition.field}\` is one of ${transition.from.map((value) => `\`${value}\``).join(", ")}`
      }. Sets \`${transition.field}\` → \`${transition.to}\`.`,
    );
  }

  return `## ${names.label} (\`${plan.entity.id}\`)

${pageBlock}
### Mutations

${mutations.length === 0 ? "_none_" : mutations.join("\n")}
`;
};

export interface UiContractOptions {
  readonly rbac: boolean;
  readonly mcp: boolean;
  readonly mock: boolean;
}

export const uiContractFile = (
  title: string,
  plan: GenerationPlan,
  { rbac, mcp, mock }: UiContractOptions,
): GeneratedFile => {
  const backlog = uiBacklog(plan);
  const pages =
    backlog.length === 0
      ? "_No process pages required._"
      : backlog
          .map(
            (item) =>
              `- \`inertia/pages/${item.page}.vue\` (\`${item.route}\`)`,
          )
          .join("\n");

  return file(
    "UI.md",
    `# UI contract — ${title}

Codegen built the **foundation** (database, models, validators, controllers, routes, auth,${rbac ? " RBAC," : ""}${mcp ? " MCP," : ""} SES mail, S3 storage, design tokens, and shadcn-style primitives). **Process UI is yours to invent.**

Every page listed below exists under \`inertia/pages/\` as a typed stub (marked \`${STUB_PAGE_MARKER}\`): it declares the props its controller passes to \`inertia.render\` and shows no process UI. Replace each stub with the real page; keep its props in step with the controller. You may redesign layouts, navigation, dashboard, marketing surfaces, motion, and components however you want. Prefer the product and design sources over generic admin CRUD.

## Rules

1. Before writing any code, write a multi-step implementation plan from this contract (shared layout and navigation, then each backlog page with its route, props and mutations${rbac ? ", the permissions each page and action checks" : ""}, then verification) and show it to the user. Implement it step by step; do not start on pages until the plan exists.
2. Replace every stub page so the matching route works end-to-end. When you are done, no file under \`inertia/pages/\` contains \`${STUB_PAGE_MARKER}\`.
3. Wire mutations with Adonis Inertia \`Form\` (or \`router\`) to the route names below — do not invent parallel APIs.
4. ${rbac ? "Hide or disable actions the user cannot perform (`useCan` / `permissions` shared props)." : "RBAC is off; every signed-in user may use every action."}
5. Keep identity values and labels separate; use transformer props as provided.
6. After UI work: \`npm run typecheck\` and \`node ace build\` in the app directory.
7. Do **not** call FDEA \`generate_application\` again to change UI — edit this app in place. Regenerate only into a new empty directory when the process model or schema changes.

## Backlog

${pages}
${
  mock
    ? `
## Mock data

This is a prototype: the database holds mock records only, loaded by \`node ace db:seed\` from \`database/seeders/mock_data_seeder.ts\`. They are fictional; present them as such.
`
    : ""
}
## Shared foundation

- Design tokens: \`inertia/css/app.css\`
- Optional primitives: \`inertia/components/ui/*\`, \`form_field\`, \`page_header\`, \`flash_toasts\`
- Layouts you may replace: \`inertia/layouts/app.vue\`, \`inertia/layouts/auth.vue\`
- Auth page (keep working): \`inertia/pages/auth/login.vue\`
- Client helpers: \`urlFor\` / \`Form\` from \`~/client\` and \`@adonisjs/inertia/vue\`
- Types: \`import type { Data } from '@generated/data'\`

${plan.entities.map((entity) => entitySection(entity, mcp)).join("\n")}
`,
  );
};
