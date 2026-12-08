import type { ApplicationGenerator } from "./application/ports.js";
import { FdeaService } from "./application/FdeaService.js";
import { AdonisGenerator } from "./codegen/adonis/AdonisGenerator.js";
import { AstroGenerator } from "./codegen/astro/AstroGenerator.js";
import { StackGenerator } from "./codegen/StackGenerator.js";
import { PgGenerationQueue } from "./cloud/GenerationJobs.js";
import { ZipPackager } from "./cloud/ZipPackager.js";
import type { Queryable } from "./db/pool.js";
import {
  createFetcher,
  publicOnly,
  TesseractOcr,
  type OcrPort,
} from "./ingestion/index.js";
import type { BlobStore } from "./storage/BlobStore.js";
import { CloudProjectStore } from "./store/CloudProjectStore.js";
import { DiskProjectStore, resolveHome } from "./store/DiskProjectStore.js";

export const createGenerator = (): ApplicationGenerator =>
  new StackGenerator({
    fullstack: new AdonisGenerator(),
    static: new AstroGenerator(),
  });

/** Local stdio server and CLI: projects on disk, generation into out_dir. */
export const createProductionService = (
  env: NodeJS.ProcessEnv = process.env,
): FdeaService =>
  new FdeaService({
    store: new DiskProjectStore(resolveHome(env)),
    ocr: new TesseractOcr(),
    generator: createGenerator(),
  });

export interface CloudServiceDeps {
  readonly db: Queryable;
  readonly blobs: BlobStore;
  readonly accountId: string;
  readonly signedUrlSeconds: number;
  readonly generator: ApplicationGenerator;
  readonly ocr: OcrPort;
  /** Wakes the generate worker after a job is queued. */
  readonly notifyWorker: () => void;
}

/** Cloud server: one service per account, on PostgreSQL and object storage. */
export const createCloudService = (deps: CloudServiceDeps): FdeaService =>
  new FdeaService({
    store: new CloudProjectStore({
      db: deps.db,
      blobs: deps.blobs,
      accountId: deps.accountId,
      signedUrlSeconds: deps.signedUrlSeconds,
    }),
    ocr: deps.ocr,
    generator: deps.generator,
    fetch: createFetcher(publicOnly),
    delivery: {
      mode: "cloud",
      queue: new PgGenerationQueue({
        db: deps.db,
        blobs: deps.blobs,
        accountId: deps.accountId,
        signedUrlSeconds: deps.signedUrlSeconds,
        notify: deps.notifyWorker,
      }),
      packager: new ZipPackager(deps.blobs, deps.accountId),
    },
  });
