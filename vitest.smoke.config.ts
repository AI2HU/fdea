import { defineConfig } from "vitest/config";

/** Real generation runs: network access, minutes per combo. `npm run smoke`. */
export default defineConfig({
  test: {
    include: ["tests/smoke/**/*.smoke.ts"],
    testTimeout: 45 * 60_000,
    hookTimeout: 10 * 60_000,
    fileParallelism: false,
  },
});
