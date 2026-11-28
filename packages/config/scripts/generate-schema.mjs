#!/usr/bin/env node
/**
 * Writes config.schema.json from the Zod schema in src/schema.ts. Run it after
 * changing that schema: `pnpm --filter @clipy/local-config run schema`. A test
 * fails while the checked-in file is stale.
 *
 * It loads the TypeScript source directly, which needs Node 22.18 or newer
 * (or 22.6+ with --experimental-strip-types).
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
let schema;
try {
  schema = await import(pathToFileURL(join(here, "..", "src", "schema.ts")).href);
} catch (error) {
  if (error?.code !== "ERR_UNKNOWN_FILE_EXTENSION") throw error;
  console.error("Cannot load src/schema.ts: this needs Node 22.18 or newer, or node --experimental-strip-types.");
  process.exit(1);
}
const out = join(here, "..", "config.schema.json");
writeFileSync(out, `${JSON.stringify(schema.storedConfigJsonSchema(), null, 2)}\n`);
console.log(`Wrote ${out}`);
