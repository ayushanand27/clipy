#!/usr/bin/env node
// Fetch the AREC reference validator (MIT, github.com/arecformat/arec) at a
// pinned commit, check both files against pinned SHA-256 sums, and print the
// path of `bin/arec-validate.mjs`. A cached copy whose sums match is reused,
// so the network is touched once, before the tests, never during them.
//
//   node scripts/arec-validator.mjs [cache-dir]
//
// The Rust test `the_written_arec_passes_the_strict_validator` reads the
// printed path from AREC_VALIDATOR.
//
// To move the pin: pick a commit of arecformat/arec, update COMMIT and both
// sums (`shasum -a 256 validator/validate.mjs bin/arec-validate.mjs`).

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMMIT = 'd75aefbe9c482fe9e5e7c6bab6945a4b2684140e'; // AREC 1.4.0
export const FILES = {
  'validator/validate.mjs': '69faa204746041024e878ce04a1b50ae57323b10d521951c68fb547ab7e68a39',
  'bin/arec-validate.mjs': '56b0da9c6511936082cc20fbfb12f5f56de57ef1ca9f97e007b1a91da8a06c8a',
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Throws unless `bytes` hash to the pinned sum for `file`. */
export function verify(file, bytes) {
  const actual = sha256(bytes);
  if (actual !== FILES[file]) {
    throw new Error(`${file}: SHA-256 ${actual} does not match the pinned ${FILES[file]} (arecformat/arec@${COMMIT})`);
  }
}

async function cached(path, file) {
  try {
    verify(file, await readFile(path));
    return true;
  } catch {
    return false;
  }
}

/** Returns the path of the validator's CLI inside `dir`, downloading what is missing or altered. */
export async function ensureValidator(dir, fetchImpl = fetch) {
  for (const file of Object.keys(FILES)) {
    const path = join(dir, file);
    if (await cached(path, file)) continue;
    const url = `https://raw.githubusercontent.com/arecformat/arec/${COMMIT}/${file}`;
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    verify(file, bytes);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.tmp`, bytes);
    await rename(`${path}.tmp`, path);
  }
  return join(dir, 'bin/arec-validate.mjs');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = resolve(process.argv[2] ?? join(here, '../src-tauri/target/arec-validator'));
  try {
    process.stdout.write(`${await ensureValidator(dir)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
