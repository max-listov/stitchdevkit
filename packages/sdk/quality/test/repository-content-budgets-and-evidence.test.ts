import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { repositoryContentFromPassport } from '../src/passport-content.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import {
  inspectRepositoryContent,
  verifyRepositoryContentReceipt,
} from '../src/repository-content.ts';
import type { RepositoryOperationEvidence } from '../src/repository-content-contract.ts';
import {
  contentDigest,
  inventoryRepository,
} from '../src/repository-content-inventory.ts';
import {
  REPOSITORY_INSPECTION_LIMITS,
  REPOSITORY_INSPECTION_MAXIMUMS,
  type RepositoryInspectionBudget,
  RepositoryInspectionBudgetSchema,
} from '../src/repository-content-limits.ts';
import {
  createRepositoryContentFixture,
  layoutOf,
} from './repository-content-test-helpers.ts';

const tempRoot = temporaryRoots();
const fixture = () => createRepositoryContentFixture(tempRoot);

test('confirmation spends the remaining bytes and entries of one inspection', async () => {
  const input = await fixture();
  const baseline = await inspectRepositoryContent(input);
  for (const budget of [
    { bytes: baseline.bytes * 2 - 1 },
    { entries: baseline.entries * 2 - 1 },
  ]) {
    const limited = await inspectRepositoryContent({ ...input, budget });
    expect(limited.complete).toBe(false);
    expect(limited.findings.some((finding) => finding.reason === 'limit')).toBe(true);
  }
  const exact = await inspectRepositoryContent({
    ...input,
    budget: { bytes: baseline.bytes * 2, entries: baseline.entries * 2 },
  });
  expect(exact.complete).toBe(true);
});

test('inventory honors an already exhausted shared deadline', async () => {
  const input = await fixture();
  const inventory = await inventoryRepository(input.root, REPOSITORY_INSPECTION_LIMITS, {
    deadline: -1,
    entries: 0,
    bytes: 0,
  });
  expect(inventory.complete).toBe(false);
  expect(inventory.findings).toContainEqual({ path: '.', reason: 'limit' });
});

test('missing checkout and bounded oversized inspection are unknown rather than green', async () => {
  const input = await fixture();
  const missing = await inspectRepositoryContent({
    ...input,
    root: path.join(input.root, 'absent'),
  });
  expect(missing.complete).toBe(false);
  expect(missing.observations.contentBoundary.status).toBe('unknown');
  await writeFile(path.join(input.root, 'large'), Buffer.alloc(65 * 1024 * 1024));
  const large = await inspectRepositoryContent(input);
  expect(large.complete).toBe(false);
  expect(large.limits).toEqual(REPOSITORY_INSPECTION_LIMITS);
  expect(large.findings.some((entry) => entry.reason === 'limit')).toBe(true);
  /*
   * And an incomplete receipt is refused by verification. This assertion used to
   * live on a receipt made incomplete by a symlink; a symlink is now something
   * the walk saw rather than something it missed, so the claim moved to a walk
   * that genuinely stopped.
   */
  await expect(verifyRepositoryContentReceipt(input, large)).rejects.toThrow(
    'incomplete',
  );

  input.budget = { bytes: 132 * 1024 * 1024 };
  const expanded = await inspectRepositoryContent(input);
  expect(expanded.complete).toBe(true);
  expect(expanded.limits).toEqual({
    ...REPOSITORY_INSPECTION_LIMITS,
    bytes: 132 * 1024 * 1024,
  });
  expect(await verifyRepositoryContentReceipt(input, expanded)).toEqual(expanded);

  input.budget = { bytes: 134 * 1024 * 1024 };
  await expect(verifyRepositoryContentReceipt(input, expanded)).rejects.toThrow('stale');

  input.budget = { bytes: 132 * 1024 * 1024 };
  const { limits: _limits, receiptDigest: _receiptDigest, ...legacyBody } = expanded;
  await expect(
    verifyRepositoryContentReceipt(input, {
      ...legacyBody,
      receiptDigest: contentDigest(legacyBody),
    }),
  ).rejects.toThrow('stale');

  /*
   * A ceiling refuses by name, and it refuses before the walk.
   *
   * The first version of this assertion was `rejects.toThrow()` with nothing to
   * match, and it proved only that something had gone wrong — a typo in the
   * fixture would have printed the same green. Worse, the ceiling is written in
   * two schemas: one bounds what a caller may ask for, the other bounds what a
   * receipt may claim. Deleting the caller's ceiling left all twenty tests
   * green, because the second one caught the value on its way into the limits.
   * So the message has to name the door it was refused at — `budget.<field>` is
   * the caller's, a bare field name is the receipt's.
   *
   * The root below does not exist. An inspection that reached the filesystem
   * would answer that with an incomplete receipt rather than a refusal, so the
   * refusal is the ordering: nothing is read on a budget nobody may ask for.
   */
  const absent = { ...input, root: path.join(input.root, 'absent') };
  const callerOwned: (keyof RepositoryInspectionBudget)[] = [
    'entries',
    'bytes',
    'milliseconds',
  ];
  for (const field of callerOwned) {
    await expect(
      inspectRepositoryContent({
        ...absent,
        budget: Object.fromEntries([[field, REPOSITORY_INSPECTION_MAXIMUMS[field] + 1]]),
      }),
    ).rejects.toThrow(
      new RegExp(String.raw`"code": "too_big"[\s\S]*"budget",\s*"${field}"`),
    );
  }
  /* And a budget of nothing is a mistake, not an instruction to see nothing. */
  await expect(
    inspectRepositoryContent({ ...absent, budget: { bytes: 0 } }),
  ).rejects.toThrow(/"code": "too_small"[\s\S]*"budget",\s*"bytes"/);

  const entryBound = await inspectRepositoryContent({ ...input, budget: { entries: 1 } });
  expect(entryBound.complete).toBe(false);
  expect(entryBound.findings.some((entry) => entry.reason === 'limit')).toBe(true);

  const timeBound = await inspectRepositoryContent({
    ...input,
    budget: { bytes: 132 * 1024 * 1024, milliseconds: 1 },
  });
  expect(timeBound.complete).toBe(false);
  expect(timeBound.findings.some((entry) => entry.reason === 'limit')).toBe(true);
});

test('a wider budget buys a longer walk, not a quieter one', async () => {
  /*
   * The control a raised limit has to earn.
   *
   * A caller who owns a large checkout asks for more bytes because the walk
   * stopped, and the walk stopping is the only thing they can see. What they
   * cannot see is whether the larger number also quietened what the walk had
   * already found — and a budget that bought silence would be worth more to a
   * repository with something to hide than to the one that asked for it. So the
   * same tree is walked past the default and every earlier verdict is required
   * back unchanged: the symlink is still refused, the unclassified file is still
   * named, and the boundary is still a violation.
   */
  const input = await fixture();
  const outside = await tempRoot('outside-budget-');
  await writeFile(path.join(outside, 'secret'), 'do not read');
  await symlink(path.join(outside, 'secret'), path.join(input.root, 'src/file'));
  await writeFile(path.join(input.root, 'large'), Buffer.alloc(65 * 1024 * 1024));
  input.budget = { bytes: 132 * 1024 * 1024 };
  const receipt = await inspectRepositoryContent(input);
  expect(receipt.complete).toBe(true);
  expect(receipt.findings).toContainEqual({ path: 'src/file', reason: 'symlink' });
  expect(receipt.findings).toContainEqual({ path: 'large', reason: 'unclassified' });
  expect(receipt.observations.contentBoundary.status).toBe('violation');
  expect(JSON.stringify(receipt)).not.toContain('do not read');
  /*
   * And what the walk never reached is not bought either. A checkout that is
   * not there stays incomplete at the largest budget the ceilings allow: the
   * missing answer was never a question of how long we were willing to look.
   */
  const missing = await inspectRepositoryContent({
    ...input,
    root: path.join(input.root, 'absent'),
    budget: {
      bytes: REPOSITORY_INSPECTION_MAXIMUMS.bytes,
      entries: REPOSITORY_INSPECTION_MAXIMUMS.entries,
      milliseconds: REPOSITORY_INSPECTION_MAXIMUMS.milliseconds,
    },
  });
  expect(missing.complete).toBe(false);
  expect(missing.observations.contentBoundary.status).toBe('unknown');
});

test('traversal depth and finding count are not the caller to widen', async () => {
  /*
   * Which numbers the caller owns, and which stay with the validator.
   *
   * `entries`, `bytes` and `milliseconds` say how much one run may cost, and
   * whoever owns the checkout is the one who should say it. `depth` and
   * `findings` say something else — how far into a tree an inspection still
   * calls itself an inspection, and how much of the answer a receipt is allowed
   * to be. Handing those over would let a budget change what the words mean
   * rather than what the run costs. The budget refuses them by name instead of
   * ignoring them, because a limit silently dropped reads exactly like a limit
   * applied.
   */
  expect(() => RepositoryInspectionBudgetSchema.parse({ depth: 100 })).toThrow('depth');
  expect(() => RepositoryInspectionBudgetSchema.parse({ findings: 300 })).toThrow(
    'findings',
  );
  const input = await fixture();
  const deep = path.join(
    input.root,
    'src',
    Array.from({ length: 50 }, (_, level) => `level-${level}`).join('/'),
  );
  await mkdir(deep, { recursive: true });
  await writeFile(path.join(deep, 'leaf.ts'), 'export const leaf = 1;\n');
  const receipt = await inspectRepositoryContent({
    ...input,
    budget: {
      bytes: REPOSITORY_INSPECTION_MAXIMUMS.bytes,
      entries: REPOSITORY_INSPECTION_MAXIMUMS.entries,
      milliseconds: REPOSITORY_INSPECTION_MAXIMUMS.milliseconds,
    },
  });
  expect(receipt.limits?.depth).toBe(REPOSITORY_INSPECTION_LIMITS.depth);
  expect(receipt.complete).toBe(false);
  expect(receipt.findings.some((entry) => entry.reason === 'limit')).toBe(true);
  expect(receipt.observations.contentBoundary.status).toBe('unknown');
});

test('an attestation is bound to the bounds the inspection ran under', async () => {
  /*
   * Why the budget belongs to the input identity and not only to the receipt.
   *
   * A caller attestation names an `inputDigest` and says «under exactly this
   * input I observed X». That digest already folds in the validator version and
   * the entry list; the budget is the third thing that decides what a run was.
   * The tree below is byte-identical across both inspections, so nothing but the
   * bound changed — and the attestation still stops counting, because evidence
   * gathered beside one walk is not evidence about a different one.
   *
   * The direction of the mistake settles it. Carrying the attestation across
   * would print a green sourced from a run nobody made; refusing to carry it
   * costs one re-collection and says `unknown` in the meantime.
   */
  const input = await fixture();
  const initial = await inspectRepositoryContent(input);
  const proof: RepositoryOperationEvidence = {
    operation: 'repository.build-independence/v1',
    repositoryId: initial.repositoryId,
    inputDigest: initial.inputDigest,
    status: 'conforms',
    reason: 'Isolated source build succeeded',
    scope: 'isolated-source-build',
    validatorVersion: 'example-validator/1',
    observedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  input.evidence = [proof];
  const attested = await inspectRepositoryContent(input);
  expect(attested.observations.buildIndependence.status).toBe('conforms');
  input.budget = { bytes: 128 * 1024 * 1024 };
  const rebudgeted = await inspectRepositoryContent(input);
  expect(rebudgeted.entries).toBe(attested.entries);
  expect(rebudgeted.bytes).toBe(attested.bytes);
  expect(rebudgeted.inputDigest).not.toBe(attested.inputDigest);
  expect(rebudgeted.observations.buildIndependence.status).toBe('unknown');
});

test('operation evidence binds exact inputs, distinguishes coupling, and expires honestly', async () => {
  const input = await fixture();
  const initial = await inspectRepositoryContent(input);
  const proof: RepositoryOperationEvidence = {
    operation: 'repository.build-independence/v1',
    repositoryId: initial.repositoryId,
    inputDigest: initial.inputDigest,
    status: 'violation',
    reason: 'Build depends on an undeclared sibling checkout',
    scope: 'isolated-source-build',
    validatorVersion: 'example-validator/1',
    observedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  input.evidence = [proof];
  const receipt = await inspectRepositoryContent(input);
  expect(receipt.observations.buildIndependence.status).toBe('violation');
  expect(receipt.observations.buildIndependence.provenance).toBe('caller-attestation');
  expect(receipt.observations.buildIndependence.evidence).toEqual(proof);
  expect(receipt.observations.publicationHistory.status).toBe('unknown');
  expect(await verifyRepositoryContentReceipt(input, receipt)).toEqual(receipt);
  input.evidence = [{ ...proof, validatorVersion: 'different-validator/1' }];
  await expect(verifyRepositoryContentReceipt(input, receipt)).rejects.toThrow('stale');
  input.evidence = [proof];
  proof.status = 'conforms';
  expect(
    (await inspectRepositoryContent(input)).observations.buildIndependence.status,
  ).toBe('conforms');
  proof.expiresAt = new Date(Date.now() - 500).toISOString();
  expect(
    (await inspectRepositoryContent(input)).observations.buildIndependence.status,
  ).toBe('unknown');
  proof.expiresAt = new Date(Date.now() + 60_000).toISOString();
  await writeFile(path.join(input.root, 'src/index.ts'), 'changed');
  expect(
    (await inspectRepositoryContent(input)).observations.buildIndependence.status,
  ).toBe('unknown');
});

test('layout violations, explicit unclassified content and duplicate evidence stay distinct', async () => {
  const input = await fixture();
  layoutOf(input).documentationRoots.splice(0, 1, 'missing', 'src/index.ts');
  layoutOf(input).surfaces.push({
    path: 'src/index.ts',
    classification: 'unclassified',
  });
  const receipt = await inspectRepositoryContent(input);
  expect(receipt.observations.documentation.status).toBe('violation');
  expect(receipt.observations.contentBoundary.status).toBe('unknown');
  expect(receipt.findings).toContainEqual({ path: 'missing', reason: 'missing-root' });
  expect(receipt.findings).toContainEqual({
    path: 'src/index.ts',
    reason: 'not-directory',
  });
  const proof: RepositoryOperationEvidence = {
    operation: 'repository.publication-history/v1',
    repositoryId: receipt.repositoryId,
    inputDigest: receipt.inputDigest,
    status: 'unknown',
    reason: 'History is shallow',
    scope: 'history',
    validatorVersion: 'example/1',
    observedAt: new Date(Date.now() - 100).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  input.evidence = [proof];
  const history = await inspectRepositoryContent(input);
  expect(history.observations.publicationHistory.reason).toBe('History is shallow');
  input.evidence = [proof, proof];
  expect(
    (await inspectRepositoryContent(input)).observations.publicationHistory.provenance,
  ).toBe('not-observed');
  input.evidence = [{ ...proof, repositoryId: 'another' }];
  expect(
    (await inspectRepositoryContent(input)).observations.publicationHistory.provenance,
  ).toBe('not-observed');
  /*
   * Both refusals are asserted where the shape is built, which is the only way
   * in. They used to live in a second declaration schema; when the reader moved
   * to the repository's own document, one was carried across by hand and the
   * other was left behind — and `inspectRepositoryContent` answered `conforms`
   * for a declaration classifying one path twice, because the finder takes
   * whichever entry comes first.
   */
  expect(() =>
    repositoryContentFromPassport(
      PassportSchema.parse({
        ...input.declaration,
        identity: {
          ...input.declaration.identity,
          policy: 'client-source',
        },
        source: {
          repositoryId: 'example-source',
          policy: 'client-source',
          documentationRoot: 'docs',
        },
      }),
    ),
  ).toThrow(/must be own-private/);
  const surface = layoutOf(input).surfaces[0];
  expect(() =>
    repositoryContentFromPassport(
      PassportSchema.parse({
        ...input.declaration,
        layout: { ...input.declaration.layout, surfaces: [surface, surface] },
      }),
    ),
  ).toThrow(/classifies .* more than once/);
});
