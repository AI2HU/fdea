import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { zip, type Zippable } from "fflate";
import type { ArtifactPackager } from "../application/ports.js";
import {
  err,
  messageOf,
  ok,
  type FdeaError,
  type Result,
} from "../domain/result.js";
import {
  artifactKey,
  contentTypeOf,
  type BlobStore,
} from "../storage/BlobStore.js";

/** Reinstalled from the lockfile; never shipped in the archive. */
const SKIPPED = new Set(["node_modules", ".git"]);

const collect = async (
  root: string,
  into: Zippable,
  prefix: string,
): Promise<void> => {
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory)) {
      if (SKIPPED.has(entry)) continue;
      const path = join(directory, entry);
      const info = await lstat(path);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walk(path);
      } else if (info.isFile()) {
        const name = `${prefix}/${relative(root, path).split(sep).join("/")}`;
        into[name] = new Uint8Array(await readFile(path));
      }
    }
  };
  await walk(root);
};

export const zipDirectory = async (directory: string): Promise<Uint8Array> => {
  const files: Zippable = {};
  await collect(directory, files, basename(directory));
  return new Promise((resolve, reject) => {
    zip(files, { level: 6 }, (error, data) =>
      error ? reject(error) : resolve(data),
    );
  });
};

/** Packs the generated application into a zip and uploads it for one account. */
export class ZipPackager implements ArtifactPackager {
  constructor(
    private readonly blobs: BlobStore,
    private readonly accountId: string,
  ) {}

  async pack(input: {
    readonly directory: string;
    readonly projectId: string;
    readonly jobId: string;
  }): Promise<Result<{ readonly objectKey: string }, FdeaError>> {
    const objectKey = artifactKey(this.accountId, input.projectId, input.jobId);
    try {
      const archive = await zipDirectory(input.directory);
      await this.blobs.put(objectKey, archive, contentTypeOf(objectKey));
      return ok({ objectKey });
    } catch (cause) {
      return err({
        tag: "storage_failure",
        message: `Packing the application failed: ${messageOf(cause)}`,
      });
    }
  }
}
