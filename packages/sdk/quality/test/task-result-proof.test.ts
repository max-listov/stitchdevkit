import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { canonicalDigest } from 'stitchdevkit';
import { canonicalDigest as webDigest } from 'stitchdevkit/canonical-json-web';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { TaskResultPublicationProofSchema } from '../src/task-result-contract.ts';
import { verifyTaskResultProof } from '../src/task-result-proof.ts';
import {
  ReleaseRequirementsResolutionSchema,
  resolveReleaseRequirements,
} from '../src/task-result-resolver.ts';
import {
  corruptProofs,
  proof,
  proofPage,
  requirement,
} from './fixtures/task-result-proof.ts';

const temporary = temporaryRoots();

test('one verifier enforces contents, generic artifact binding and publication digest in both runtimes', async () => {
  expect(verifyTaskResultProof(proof, 'publication', canonicalDigest)).toEqual(proof);
  expect(await verifyTaskResultProof(proof, 'publication', webDigest)).toEqual(proof);
  const resolve = (input: unknown) =>
    resolveReleaseRequirements({
      requirements: [requirement],
      readPage: async () => proofPage(input),
      maxPages: 1,
    });
  expect((await resolve(proof)).results[0]?.status).toBe('satisfied');
  for (const corrupted of corruptProofs) {
    expect(TaskResultPublicationProofSchema.safeParse(corrupted).success).toBe(true);
    expect(() =>
      verifyTaskResultProof(corrupted, 'publication', canonicalDigest),
    ).toThrow(/task-result-.*-invalid/);
    await expect(
      verifyTaskResultProof(corrupted, 'publication', webDigest),
    ).rejects.toThrow(/task-result-.*-invalid/);
    expect((await resolve(corrupted)).results[0]).toMatchObject({
      status: 'unavailable',
      reason: 'incomplete-link',
      cause: expect.stringMatching(/task-result-.*-invalid/),
    });
  }
});

test('browser resolver bundles and rejects malformed proofs with no Bun, Node or filesystem', async () => {
  const root = await temporary('task-result-proof-browser-');
  const output = path.join(root, 'browser.js');
  await requireProcess(
    [
      'bun',
      'build',
      fileURLToPath(import.meta.resolve('stitchdevkit/quality/requirements')),
      '--target=browser',
      '--format=cjs',
      '--outfile',
      output,
    ],
    root,
  );
  const bytes = await readFile(output, 'utf8');
  expect(bytes).not.toMatch(/(?:require\(|from\s*)["'](?:node:|bun["'])/);
  const exported = {};
  const context = createContext({
    exports: exported,
    module: { exports: exported },
    crypto: globalThis.crypto,
    TextEncoder,
    AbortSignal,
    URL,
  });
  expect(
    runInContext('[typeof Bun, typeof process, typeof require].join(",")', context),
  ).toBe('undefined,undefined,undefined');
  expect(() => runInContext('require("node:fs")', context)).toThrow();
  runInContext(bytes, context, { timeout: 5000 });
  for (const fixture of [proof, ...corruptProofs]) {
    const value: unknown = await runInContext(
      `module.exports.resolveReleaseRequirements({requirements: ${JSON.stringify([requirement])}, readPage: async () => (${JSON.stringify(proofPage(fixture))}), maxPages: 1})`,
      context,
      { timeout: 5000 },
    );
    const result = ReleaseRequirementsResolutionSchema.parse(value);
    if (fixture === proof)
      expect(result.results[0]).toMatchObject({ status: 'satisfied' });
    else
      expect(result.results[0]).toMatchObject({
        status: 'unavailable',
        reason: 'incomplete-link',
      });
  }
});
