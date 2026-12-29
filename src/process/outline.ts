/** One thing the user is asked to approve, and what it holds. */
export interface OutlineEntry {
  readonly name: string;
  readonly items: readonly string[];
}

/** Plain text for dialogs and terminals, which render no Markdown. */
export const outlineText = (outline: readonly OutlineEntry[]): string =>
  outline
    .map(
      ({ name, items }) =>
        `- ${name}: ${items.length === 0 ? "nothing" : items.join("; ")}`,
    )
    .join("\n");
