import { createInterface } from "node:readline/promises";
import type { UserChannel } from "./application/ports.js";
import { TOOL_DESCRIPTIONS } from "./contracts/toolDescriptions.js";
import { outlineText } from "./process/outline.js";

const quotePosix = (value: string): string =>
  /^[\w@%+=:,./-]+$/.test(value)
    ? value
    : `'${value.replaceAll("'", `'\\''`)}'`;

const quotePowerShell = (value: string): string =>
  `'${value.replaceAll("'", "''")}'`;

/** Asks for an approval in the terminal of the user: PowerShell on Windows. */
export const approvalCommand = (
  tool: keyof typeof TOOL_DESCRIPTIONS,
  projectId: string,
  env: NodeJS.ProcessEnv = process.env,
  entry: string | undefined = process.argv[1],
  platform: NodeJS.Platform = process.platform,
): string => {
  const windows = platform === "win32";
  const quote = windows ? quotePowerShell : quotePosix;
  const home = env["FDEA_HOME"] ?? "";
  const setHome = windows
    ? `$env:FDEA_HOME=${quote(home)};`
    : `FDEA_HOME=${quote(home)}`;
  return [
    ...(home === "" ? [] : [setHome]),
    ...(entry === undefined ? ["fdea"] : ["node", quote(entry)]),
    TOOL_DESCRIPTIONS[tool].cli,
    projectId,
  ].join(" ");
};

export const terminalInstruction = (
  command: string,
  platform: NodeJS.Platform = process.platform,
): string =>
  `Ask the user to run this in their own ${platform === "win32" ? "PowerShell window" : "terminal"}, and do not run it for them: ${command}`;

export interface Terminal {
  readonly input: NodeJS.ReadableStream & { readonly isTTY?: boolean };
  readonly output: NodeJS.WritableStream & { readonly isTTY?: boolean };
}

/**
 * Asks a person at a terminal. Without one, as when an agent runs the command,
 * there is nobody to ask. The question goes to stderr: stdout carries JSON.
 */
export const terminalUser = (
  { input, output }: Terminal = {
    input: process.stdin,
    output: process.stderr,
  },
): UserChannel => ({
  ask: async ({ tool, project_id: projectId, question, details }) => {
    if (input.isTTY !== true || output.isTTY !== true) {
      return {
        decision: "unreachable",
        instead: terminalInstruction(approvalCommand(tool, projectId)),
      };
    }
    const prompt = createInterface({ input, output });
    try {
      const closed = new Promise<string>((resolve) =>
        prompt.once("close", () => resolve("")),
      );
      const answer = await Promise.race([
        prompt.question(
          `${question}\n\n${outlineText(details)}\n\nApprove? [yes/no] `,
        ),
        closed,
      ]);
      if (/^y(es)?$/i.test(answer.trim())) return { decision: "approved" };
      if (/^no?$/i.test(answer.trim())) return { decision: "rejected" };
      return { decision: "unanswered" };
    } finally {
      prompt.close();
    }
  },
});
