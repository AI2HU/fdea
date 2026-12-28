import { spawn } from "node:child_process";

export type CheckStatus = "pass" | "fail" | "skip";

export interface Check {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail?: string;
}

/** Collects named checks; a check that throws is recorded as a failure. */
export class Checks {
  readonly list: Check[] = [];

  record(name: string, status: CheckStatus, detail?: string): void {
    this.list.push(
      detail === undefined ? { name, status } : { name, status, detail },
    );
  }

  pass(name: string, detail?: string): void {
    this.record(name, "pass", detail);
  }

  fail(name: string, detail: string): void {
    this.record(name, "fail", detail);
  }

  skip(name: string, detail: string): void {
    this.record(name, "skip", detail);
  }

  expect(name: string, ok: boolean, detail: string): boolean {
    this.record(name, ok ? "pass" : "fail", ok ? undefined : detail);
    return ok;
  }

  /** Runs a step; a thrown error fails it and returns undefined. */
  async step<T>(name: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      const value = await run();
      this.pass(name);
      return value;
    } catch (error) {
      this.fail(name, error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  get failed(): Check[] {
    return this.list.filter((check) => check.status === "fail");
  }
}

export interface RunOutput {
  readonly code: number | null;
  readonly output: string;
  readonly timedOut: boolean;
}

export const tail = (text: string, size = 1500): string =>
  text.length <= size ? text : `…${text.slice(-size)}`;

export const run = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly input?: string;
    readonly timeoutMs?: number;
  },
): Promise<RunOutput> =>
  new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let timedOut = false;
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(
      () => {
        timedOut = true;
        child.kill("SIGKILL");
      },
      options.timeoutMs ?? 5 * 60_000,
    );
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
    if (options.input !== undefined) child.stdin.write(options.input);
    child.stdin.end();
  });

/** Runs a command and throws with its output tail when it does not exit 0. */
export const runOk = async (
  command: string,
  args: readonly string[],
  options: Parameters<typeof run>[2],
): Promise<string> => {
  const result = await run(command, args, options);
  if (result.code !== 0 || result.timedOut) {
    throw new Error(
      `\`${command} ${args.join(" ")}\` ${result.timedOut ? "timed out" : `exited ${result.code}`}: ${tail(result.output)}`,
    );
  }
  return result.output;
};
