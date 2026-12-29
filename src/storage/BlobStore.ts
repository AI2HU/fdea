/** Durable bytes addressed by key: source text, source files, archives. */
export interface BlobStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** The object's bytes, or undefined when no object has this key. */
  get(key: string): Promise<Uint8Array | undefined>;
  /** A time-limited GET URL for the object. */
  signedUrl(key: string, expiresInSeconds: number): Promise<string>;
  delete(key: string): Promise<void>;
}

export const projectPrefix = (accountId: string, projectId: string): string =>
  `accounts/${accountId}/projects/${projectId}`;

export const sourceTextKey = (
  accountId: string,
  projectId: string,
  sourceId: string,
): string => `${projectPrefix(accountId, projectId)}/sources/${sourceId}.txt`;

export const sourceFileKey = (
  accountId: string,
  projectId: string,
  fileName: string,
): string => `${projectPrefix(accountId, projectId)}/sources/${fileName}`;

export const artifactKey = (
  accountId: string,
  projectId: string,
  jobId: string,
): string => `${projectPrefix(accountId, projectId)}/artifacts/${jobId}.zip`;

const MEDIA_TYPES: Record<string, string> = {
  txt: "text/plain; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  zip: "application/zip",
};

export const contentTypeOf = (key: string): string =>
  MEDIA_TYPES[key.slice(key.lastIndexOf(".") + 1).toLowerCase()] ??
  "application/octet-stream";

/** In-process store for tests and development. */
export class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<
    string,
    { bytes: Uint8Array; contentType: string }
  >();

  async put(
    key: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<void> {
    this.objects.set(key, { bytes: new Uint8Array(bytes), contentType });
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    return this.objects.get(key)?.bytes;
  }

  async signedUrl(key: string, expiresInSeconds: number): Promise<string> {
    return `memory://${key}?expires_in=${expiresInSeconds}`;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}
