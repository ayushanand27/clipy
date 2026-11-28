import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { COMMIT, FILES, ensureValidator, verify } from './arec-validator.mjs';

const noNetwork = () => {
  throw new Error('fetched although the cache was valid');
};

test('pins the validator by full commit and SHA-256', () => {
  assert.match(COMMIT, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(FILES).sort(), ['bin/arec-validate.mjs', 'validator/validate.mjs']);
  for (const sum of Object.values(FILES)) assert.match(sum, /^[0-9a-f]{64}$/);
});

test('rejects a file whose sum does not match the pin', () => {
  assert.throws(() => verify('validator/validate.mjs', Buffer.from('export {}')), /does not match the pinned/);
});

test('a download that does not match the pin is not saved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arec-validator-'));
  const fake = async () => new Response('tampered');
  await assert.rejects(ensureValidator(dir, fake), /does not match the pinned/);
  await assert.rejects(readFile(join(dir, 'validator/validate.mjs')));
});

test('an altered cached copy is replaced, and a valid one is reused', async (t) => {
  const real = process.env.AREC_VALIDATOR;
  if (!real) {
    t.skip('set AREC_VALIDATOR to a pinned copy to run this');
    return;
  }
  const root = join(real, '../..');
  const bytes = Object.fromEntries(
    await Promise.all(Object.keys(FILES).map(async (f) => [f, await readFile(join(root, f))])),
  );
  const dir = await mkdtemp(join(tmpdir(), 'arec-validator-'));
  await mkdir(join(dir, 'validator'), { recursive: true });
  await writeFile(join(dir, 'validator/validate.mjs'), 'tampered');
  const served = [];
  const fake = async (url) => {
    const file = Object.keys(FILES).find((f) => url.endsWith(`/${COMMIT}/${f}`));
    served.push(file);
    return new Response(bytes[file]);
  };
  await ensureValidator(dir, fake);
  assert.deepEqual(served.sort(), Object.keys(FILES).sort());
  const fixed = await readFile(join(dir, 'validator/validate.mjs'));
  assert.equal(createHash('sha256').update(fixed).digest('hex'), FILES['validator/validate.mjs']);
  await ensureValidator(dir, noNetwork);
});
