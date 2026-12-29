import type { Entity } from "../contracts/processModel.js";

const words = (value: string): string[] =>
  value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());

export const snakeCase = (value: string): string => words(value).join("_");

export const kebabCase = (value: string): string => words(value).join("-");

export const pascalCase = (value: string): string =>
  words(value)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

export const camelCase = (value: string): string => {
  const pascal = pascalCase(value);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
};

export const humanize = (value: string): string => {
  const text = words(value).join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const pluralizeWord = (word: string): string => {
  if (/(s|x|z|ch|sh)$/.test(word)) return `${word}es`;
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
};

export const pluralizeId = (id: string): string => {
  const parts = id.split("_");
  const last = parts.pop() ?? id;
  return [...parts, pluralizeWord(last)].join("_");
};

/**
 * Names an entity's variable or page prop cannot take in generated code:
 * JavaScript reserved words, the variables and parameters emitted around it,
 * and the attributes Vue and Inertia keep for themselves.
 */
const RESERVED_VARIABLES: ReadonlySet<string> = new Set(
  `
  arguments await break case catch class const continue debugger default delete
  do else enum eval export extends false finally for function if implements
  import in instanceof interface let new null package private protected public
  return static super switch this throw true try typeof undefined var void
  while with yield
  args auth bouncer inertia params payload request response row rows session
  collections defineCollection file reference toolResult z
  errors flash key ref style
  `
    .trim()
    .split(/\s+/),
);

const variableName = (name: string, fallback: string): string =>
  RESERVED_VARIABLES.has(name) ? fallback : name;

export interface EntityNames {
  readonly model: string;
  readonly singularVar: string;
  readonly pluralVar: string;
  readonly plural: string;
  readonly table: string;
  readonly controllerFile: string;
  readonly controllerKey: string;
  readonly controllerClass: string;
  readonly routePath: string;
  readonly routeName: string;
  readonly pageDir: string;
  readonly policyClass: string;
  readonly validatorFile: string;
  readonly transformerClass: string;
  readonly label: string;
  readonly pluralLabel: string;
}

export const entityNames = (entity: Entity): EntityNames => {
  const plural = entity.plural_id ?? pluralizeId(entity.id);
  const model = pascalCase(entity.id);
  const singularVar = camelCase(entity.id);
  return {
    model,
    singularVar: variableName(singularVar, `${singularVar}Record`),
    pluralVar: variableName(camelCase(plural), `${singularVar}Records`),
    plural,
    table: plural,
    controllerFile: `${plural}_controller`,
    controllerKey: pascalCase(plural),
    controllerClass: `${pascalCase(plural)}Controller`,
    routePath: kebabCase(plural),
    routeName: plural,
    pageDir: plural,
    policyClass: `${model}Policy`,
    validatorFile: entity.id,
    transformerClass: `${model}Transformer`,
    label: entity.name,
    pluralLabel: humanize(plural),
  };
};

/**
 * A name with the id behind it when they differ. The agent chooses the name, so
 * a "Supplier" that is really a purchase request has to say so.
 */
export const nameWithId = (name: string, id: string, shown = id): string => {
  const plain = singleLine(name);
  const key = (text: string): string =>
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  return key(plain) === key(id) ? plain : `${plain} [${shown}]`;
};

/** Names come from the agent: they must not forge lines of a dialog. */
export const singleLine = (text: string): string =>
  text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
