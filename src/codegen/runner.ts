import { spawn } from "node:child_process";

export interface CommandResult {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly output: string;
}

export interface CommandOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
}

export interface CommandRunner {
  run(
    command: string,
    args: readonly string[],
    options: CommandOptions,
  ): Promise<CommandResult>;
}

/** Compared in upper case: Windows variable names ignore case. */
const PASSED_VARIABLES: ReadonlySet<string> = new Set([
  // System and user
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "TZ",
  // Windows
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  // Node.js and its version managers
  "NODE_OPTIONS",
  "VOLTA_HOME",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  // Network access
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);
const PASSED_PREFIXES = ["LC_", "XDG_", "NPM_CONFIG_"] as const;
const CREDENTIAL = /AUTH|TOKEN|PASSWORD|SECRET|OTP/;

/**
 * The environment of a generation command. Commands run third-party code
 * (package install scripts, the starter kits), so they get only what npm and
 * node need, never the credentials of this process such as DATABASE_URL.
 */
export const commandEnvironment = (
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv => {
  const passed = Object.entries(env).filter(([name]) => {
    const key = name.toUpperCase();
    return (
      PASSED_VARIABLES.has(key) ||
      (PASSED_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
        !CREDENTIAL.test(key))
    );
  });
  return {
    ...Object.fromEntries(passed),
    CI: "1",
    FORCE_COLOR: "0",
    NO_COLOR: "1",
  };
};

const OUTPUT_TAIL_BYTES = 16_000;
const ANSI = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`,
  "g",
);

export const tail = (text: string, bytes = OUTPUT_TAIL_BYTES): string =>
  text.length <= bytes ? text : `…${text.slice(text.length - bytes)}`;

export const cleanOutput = (text: string): string =>
  text.replace(ANSI, "").replace(/\r/g, "\n");

export class SpawnRunner implements CommandRunner {
  run(
    command: string,
    args: readonly string[],
    options: CommandOptions,
  ): Promise<CommandResult> {
    return new Promise((resolve) => {
      let output = "";
      let timedOut = false;
      const child = spawn(command, [...args], {
        cwd: options.cwd,
        env: commandEnvironment(process.env),
        stdio: ["ignore", "pipe", "pipe"],
      });
      const append = (chunk: Buffer): void => {
        output = tail(output + chunk.toString("utf8"), OUTPUT_TAIL_BYTES * 2);
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, options.timeoutMs);
      child.on("error", (cause) => {
        clearTimeout(timer);
        resolve({
          code: null,
          timedOut,
          output: `${output}\n${cause.message}`,
        });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, timedOut, output: tail(cleanOutput(output)) });
      });
    });
  }
}
