import { expect, test } from 'bun:test';
import { mkdir, rename, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { repositoryContentFromPassport } from '../src/passport-content.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import {
  inspectRepositoryContent,
  type RepositoryContentInspectionInput,
  verifyRepositoryContentReceipt,
} from '../src/repository-content.ts';
import type {
  RepositoryContentDeclaration,
  RepositoryContentFinding,
  RepositoryOperationEvidence,
} from '../src/repository-content-contract.ts';
import type { RepositoryInventory } from '../src/repository-content-inventory.ts';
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
import { boundaryFindings } from '../src/repository-content-observations.ts';

const tempRoot = temporaryRoots();
async function fixture(): Promise<RepositoryContentInspectionInput> {
  const root = await tempRoot('repository-content-');
  await mkdir(path.join(root, 'docs/backlog'), { recursive: true });
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
  await writeFile(path.join(root, 'docs/backlog/task.md'), 'internal work');
  return {
    root,
    declaration: PassportSchema.parse({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example-library',
        policy: 'own-private',
      },
      layout: {
        documentationRoots: {
          values: ['docs'],
          reason: 'the content receipt pins the inspected documentation scope',
        },
        backlogRoots: {
          values: ['docs/backlog'],
          reason: 'the content receipt pins the inspected backlog scope',
        },
        surfaces: [
          { path: 'src', classification: 'deliverable' },
          { path: 'docs', classification: 'internal' },
        ],
      },
      rules: { deferred: {} },
    }),
    registeredRepositoryIds: ['example-library'],
  };
}

/** The fixture always declares a layout; this says so once, loudly if it stops. */
function layoutOf(input: RepositoryContentInspectionInput): {
  documentationRoots: string[];
  backlogRoots: string[];
  surfaces: {
    path: string;
    classification: 'deliverable' | 'internal' | 'unclassified';
  }[];
} {
  /* The live object, not a re-parse: these tests vary the fixture in place. */
  const { layout } = input.declaration;
  if (!layout?.documentationRoots || !layout.backlogRoots || !layout.surfaces) {
    throw new Error('fixture declares no layout');
  }
  return {
    documentationRoots: Array.isArray(layout.documentationRoots)
      ? layout.documentationRoots
      : layout.documentationRoots.values,
    backlogRoots: Array.isArray(layout.backlogRoots)
      ? layout.backlogRoots
      : layout.backlogRoots.values,
    surfaces: layout.surfaces,
  };
}

test('unavailable wildcard roots return evidence and unmatched accessible roots are findings', async () => {
  const input = await fixture();
  if (!input.declaration.layout) throw new Error('missing fixture layout');
  input.declaration.layout.backlogRoots = ['projects/*/docs/backlog'];
  const absent = await inspectRepositoryContent({
    ...input,
    root: path.join(input.root, 'absent'),
  });
  expect(absent.complete).toBe(false);
  expect(absent.findings).toContainEqual({ path: '.', reason: 'unavailable' });
  const unmatched = await inspectRepositoryContent(input);
  expect(unmatched.complete).toBe(true);
  expect(unmatched.findings).toContainEqual({
    path: 'projects/*/docs/backlog',
    reason: 'missing-root',
  });
});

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

test('wildcard roots resolve from inventoried stage directories', async () => {
  const input = await fixture();
  if (!input.declaration.layout) throw new Error('missing fixture layout');
  input.declaration.layout.backlogRoots = ['docs/*/backlog'];
  await mkdir(path.join(input.root, 'docs/example/backlog/inbox'), { recursive: true });
  const receipt = await inspectRepositoryContent(input);
  expect(receipt.complete).toBe(true);
  expect(receipt.findings.some((finding) => finding.reason === 'missing-root')).toBe(
    false,
  );
});

test('own-private content is valid without pretending build/history/backup were checked', async () => {
  const input = await fixture();
  const receipt = await inspectRepositoryContent(input);
  expect(receipt.complete).toBe(true);
  expect(receipt.observations.identity.status).toBe('conforms');
  expect(receipt.observations.documentation.status).toBe('conforms');
  expect(receipt.observations.contentBoundary.status).toBe('conforms');
  for (const key of ['buildIndependence', 'publicationHistory', 'backup']) {
    expect(
      Object.entries(receipt.observations).find(([name]) => name === key)?.[1].status,
    ).toBe('unknown');
  }
  expect(await verifyRepositoryContentReceipt(input, receipt)).toEqual(receipt);
});

test('split source rejects internal content, accepts public docs, and names unclassified paths', async () => {
  const input = await fixture();
  const declaration = input.declaration.identity;
  declaration.policy = 'public-source';
  const bad = await inspectRepositoryContent(input);
  expect(bad.observations.contentBoundary.status).toBe('violation');
  expect(bad.findings).toContainEqual({
    path: 'docs/backlog/task.md',
    reason: 'internal-content',
  });
  layoutOf(input).surfaces.splice(
    0,
    2,
    { path: 'src', classification: 'deliverable' },
    { path: 'docs', classification: 'deliverable' },
  );
  expect(
    (await inspectRepositoryContent(input)).observations.contentBoundary.status,
  ).toBe('conforms');
  await writeFile(path.join(input.root, 'unreviewed.txt'), 'must review');
  const review = await inspectRepositoryContent(input);
  expect(review.observations.contentBoundary.status).toBe('unknown');
  expect(review.findings).toContainEqual({
    path: 'unreviewed.txt',
    reason: 'unclassified',
  });
});

test('private workspace needs no remote and never invents a backup', async () => {
  const input = await fixture();
  input.declaration.source = {
    repositoryId: 'example-source',
    policy: 'public-source',
    documentationRoot: 'docs',
  };
  const receipt = await inspectRepositoryContent(input);
  expect(receipt.observations.contentBoundary.status).toBe('conforms');
  expect(receipt.observations.backup.status).toBe('unknown');
});

test('policy, bytes with preserved mtime, and recomputed fraudulent findings invalidate a receipt', async () => {
  const input = await fixture();
  const receipt = await inspectRepositoryContent(input);
  const fake = {
    ...receipt,
    observations: {
      ...receipt.observations,
      backup: { ...receipt.observations.backup, status: 'conforms' },
    },
  };
  await expect(verifyRepositoryContentReceipt(input, fake)).rejects.toThrow(
    'digest mismatch',
  );
  const { receiptDigest: _digest, ...fakeBody } = fake;
  await expect(
    verifyRepositoryContentReceipt(input, {
      ...fakeBody,
      receiptDigest: contentDigest(fakeBody),
    }),
  ).rejects.toThrow('stale');
  const file = path.join(input.root, 'src/index.ts');
  await utimes(file, 1, 1);
  const before = await inspectRepositoryContent(input);
  await writeFile(file, 'export const value = 2;\n');
  await utimes(file, 1, 1);
  await expect(verifyRepositoryContentReceipt(input, before)).rejects.toThrow('stale');
  const current = await inspectRepositoryContent(input);
  input.declaration.rules = {
    deferred: { 'example.grit': 'explicit policy change' },
  };
  await expect(verifyRepositoryContentReceipt(input, current)).rejects.toThrow('stale');
});

test('checkout rename preserves identity; duplicate logical identity is separate from checkout', async () => {
  const input = await fixture();
  const receipt = await inspectRepositoryContent(input);
  const moved = `${input.root}-moved`;
  await rename(input.root, moved);
  tempRoot.adopt(moved);
  input.root = moved;
  expect(await verifyRepositoryContentReceipt(input, receipt)).toEqual(receipt);
  input.registeredRepositoryIds = ['example-library', 'example-library'];
  expect((await inspectRepositoryContent(input)).observations.identity.status).toBe(
    'violation',
  );
  input.registeredRepositoryIds = [];
  expect((await inspectRepositoryContent(input)).observations.identity.status).toBe(
    'unknown',
  );
});

test('rejects escapes and unsupported declarations without interpreting caller shell', async () => {
  const input = await fixture();
  /* Judged through the document a repository actually writes, not a copy of it. */
  const declared = { ...input.declaration };
  for (const bad of ['../secret', '/etc', 'a/../b', 'a\\b', '.', 'a//b', 'C:/bad']) {
    expect(
      PassportSchema.safeParse({
        ...declared,
        layout: { ...declared.layout, documentationRoots: [bad] },
      }).success,
    ).toBe(false);
  }
  expect(PassportSchema.safeParse({ ...declared, schemaVersion: 999 }).success).toBe(
    false,
  );
  expect(
    PassportSchema.safeParse({ ...declared, buildCommand: 'touch outside' }).success,
  ).toBe(false);
  const receipt = await inspectRepositoryContent(input);
  await expect(
    verifyRepositoryContentReceipt(input, {
      ...receipt,
      schema: 'repository-content-receipt/v999',
    }),
  ).rejects.toThrow();
});

test('symlink leaves and directories are refused without reading outside bytes', async () => {
  const input = await fixture();
  const outside = await tempRoot('outside-content-');
  await writeFile(path.join(outside, 'secret'), 'do not read');
  await symlink(outside, path.join(input.root, 'src/link'));
  await symlink(path.join(outside, 'secret'), path.join(input.root, 'src/file'));
  const receipt = await inspectRepositoryContent(input);
  /*
   * The walk saw both links and refused them without reading through either.
   * That is a finding about content and not a failure to look, so the
   * inspection stays complete — it used to say otherwise, and a repository with
   * one legitimate symlink could then never report a complete inspection.
   */
  expect(receipt.complete).toBe(true);
  expect(receipt.observations.contentBoundary.status).toBe('violation');
  expect(receipt.findings).toContainEqual({ path: 'src/link', reason: 'symlink' });
  expect(receipt.findings).toContainEqual({ path: 'src/file', reason: 'symlink' });
  expect(JSON.stringify(receipt)).not.toContain('do not read');
  /* Complete, so it verifies: the refusal below belongs to a walk that stopped. */
  expect(await verifyRepositoryContentReceipt(input, receipt)).toEqual(receipt);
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

test('finding output is bounded and .git metadata never becomes content evidence', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, '.git'));
  await writeFile(
    path.join(input.root, '.git/config'),
    'metadata outside inspected content',
  );
  const initial = await inspectRepositoryContent(input);
  expect(initial.observations.contentBoundary.status).toBe('conforms');
  await writeFile(path.join(input.root, '.git/config'), 'changed metadata');
  expect(await verifyRepositoryContentReceipt(input, initial)).toEqual(initial);
  for (let index = 0; index < 257; index += 1)
    await symlink('absent', path.join(input.root, `link-${index}`));
  const bounded = await inspectRepositoryContent(input);
  expect(bounded.findings).toHaveLength(256);
  expect(bounded.findingsTruncated).toBe(true);
  /*
   * A declaration without a layout cannot be inspected, and says so — naming
   * only what has no default. The roots do have one, and demanding them here
   * while the schema refused them written out left a repository with default
   * roots no legal way to write the file at all.
   */
  const { layout: _layout, ...declaration } = input.declaration;
  await expect(inspectRepositoryContent({ ...input, declaration })).rejects.toThrow(
    'layout.surfaces',
  );
  const { receiptDigest: _digest, ...body } = initial;
  const future = { ...body, observedAt: new Date(Date.now() + 60_000).toISOString() };
  await expect(
    verifyRepositoryContentReceipt(input, {
      ...future,
      receiptDigest: contentDigest(future),
    }),
  ).rejects.toThrow('future-dated');
});

/**
 * An incomplete walk does not know what it did not reach.
 *
 * Measured at a consumer on a working tree with dependencies installed: the
 * inspection spent its whole entry budget inside `node_modules`, and the verdict
 * accused the repository of missing `docs` and `docs/backlog` — both present,
 * neither visited. The same run already reported the inspection as incomplete,
 * so the accusation added nothing except a false one, and the measure it fed
 * answered "are dependencies installed" rather than "what is in this repository".
 */
test('a root the walk never reached is not called missing', () => {
  const declaration: RepositoryContentDeclaration = {
    schemaVersion: 1,
    repositoryId: 'owner/repo',
    role: 'source',
    policy: 'public-source',
    documentationRoots: ['docs'],
    backlogRoots: ['docs/backlog'],
    surfaces: [{ path: 'src', classification: 'deliverable' }],
  };
  const inventory: RepositoryInventory = {
    entries: [{ path: 'src', kind: 'directory', digest: 'x'.repeat(64), mode: 0o755 }],
    findings: [],
    complete: false,
    bytes: 0,
    findingsTruncated: false,
  };
  const roots = (found: RepositoryContentFinding[]) =>
    found.filter((finding) => finding.reason === 'missing-root').map((f) => f.path);

  expect(roots(boundaryFindings(declaration, inventory))).toEqual([]);

  /* The control: a complete walk that did not find it means it is not there. */
  expect(roots(boundaryFindings(declaration, { ...inventory, complete: true }))).toEqual([
    'docs',
    'docs/backlog',
  ]);
});

/**
 * The walk measures what the repository owns.
 *
 * Measured at a consumer on a working tree: eight symlink findings, all inside
 * `node_modules/.bin`; the entry budget spent before the walk reached `docs`;
 * a `violation` on a repository whose own content was never looked at. The same
 * repository is green with dependencies removed, so the number was reporting
 * whether an install had run.
 */
test('installed dependencies are not the repository, at any depth', async () => {
  const input = await fixture();
  /* A symlink is an unconditional finding, so it proves whether the walk went in. */
  await mkdir(path.join(input.root, 'node_modules/.bin'), { recursive: true });
  await symlink('../somewhere', path.join(input.root, 'node_modules/.bin/tool'));
  await mkdir(path.join(input.root, 'packages/one/node_modules/.bin'), {
    recursive: true,
  });
  await symlink(
    '../elsewhere',
    path.join(input.root, 'packages/one/node_modules/.bin/tool'),
  );
  layoutOf(input).surfaces.push({ path: 'packages', classification: 'deliverable' });

  const receipt = await inspectRepositoryContent(input);

  expect(receipt.findings.filter((finding) => finding.reason === 'symlink')).toEqual([]);
  expect(receipt.complete).toBe(true);
});

/* The control: a symlink the repository does own is still found. */
test('a symlink outside installed dependencies is still a finding', async () => {
  const input = await fixture();
  await symlink('../somewhere', path.join(input.root, 'src/tool'));

  const receipt = await inspectRepositoryContent(input);

  expect(
    receipt.findings.filter((finding) => finding.reason === 'symlink').map((f) => f.path),
  ).toEqual(['src/tool']);
});

/**
 * What a finding says about the walk, and what it says about the content.
 *
 * Every finding used to make the inspection incomplete, so a repository with one
 * legitimate symlink could never produce a complete inspection, and observations
 * that had nothing to do with it went `unknown`. `limit`, `changed` and
 * `unavailable` mean the walk did not see what it was asked about; a symlink
 * means it looked and found something.
 */
test('a symlink is something the walk saw, not something it missed', async () => {
  const input = await fixture();
  await symlink('../somewhere', path.join(input.root, 'src/tool'));

  const receipt = await inspectRepositoryContent(input);

  expect(receipt.findings.map((finding) => finding.reason)).toContain('symlink');
  expect(receipt.complete).toBe(true);
  expect(receipt.observations.documentation.status).not.toBe('unknown');
});

/**
 * Build output is other people's content one tool over.
 *
 * Measured by a consumer after `node_modules` was excluded: 25,058 of 33,053
 * entries were inside one `target`, the walk hit its limit there, and every
 * observation but identity went `unknown`. It is skipped by evidence rather
 * than by name — `target` is a word a repository may use for its own directory,
 * and a sibling `Cargo.toml` is what makes this one cargo's.
 */
test('cargo build output is not the repository, and a bare target still is', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, 'crate/target'), { recursive: true });
  await writeFile(path.join(input.root, 'crate/Cargo.toml'), '[package]\n');
  await symlink('../elsewhere', path.join(input.root, 'crate/target/link'));
  /* No Cargo.toml beside this one, so it is somebody's directory. */
  await mkdir(path.join(input.root, 'src/target'), { recursive: true });
  await symlink('../elsewhere', path.join(input.root, 'src/target/link'));
  layoutOf(input).surfaces.push({ path: 'crate', classification: 'deliverable' });

  const receipt = await inspectRepositoryContent(input);

  expect(
    receipt.findings.filter((finding) => finding.reason === 'symlink').map((f) => f.path),
  ).toEqual(['src/target/link']);
});
test('a declared root that names a shape is met by the directories it matches', () => {
  /*
   * A pattern is not a path, and this lane compared strings. So a repository
   * declaring the fractal layout this package supports was accused by another
   * lane of not having the root it had just been read from — seventeen
   * directories present, one literal `data/projects/*` absent, and the verdict
   * named the absent one. A refusal about a correct repository is worse than
   * silence, because it is spent on the reader.
   */
  const declaration: RepositoryContentDeclaration = {
    schemaVersion: 1,
    repositoryId: 'owner/repo',
    role: 'source',
    policy: 'own-private',
    documentationRoots: ['data/projects/*/docs'],
    backlogRoots: ['data/projects/*/docs/backlog'],
    surfaces: [{ path: 'src', classification: 'deliverable' }],
  };
  const directory = (path: string): RepositoryInventory['entries'][number] => ({
    path,
    kind: 'directory',
    digest: 'x'.repeat(64),
    mode: 0o755,
  });
  const inventory: RepositoryInventory = {
    entries: [
      directory('src'),
      directory('data/projects/one/docs'),
      directory('data/projects/one/docs/backlog'),
    ],
    findings: [],
    complete: true,
    bytes: 0,
    findingsTruncated: false,
  };
  const roots = (found: RepositoryContentFinding[]) =>
    found.filter((finding) => finding.reason === 'missing-root').map((f) => f.path);

  expect(roots(boundaryFindings(declaration, inventory))).toEqual([]);

  /* The control: a shape nothing matches is still absent, and still said so. */
  expect(
    roots(
      boundaryFindings(
        { ...declaration, backlogRoots: ['data/other/*/docs/backlog'] },
        inventory,
      ),
    ),
  ).toEqual(['data/other/*/docs/backlog']);
});

/**
 * A Python environment is not named — it is marked.
 *
 * `.venv`, `venv`, `env` and a bare project name are all in use for the same
 * thing, so a name-based skip would miss four of them and, worse, would skip a
 * repository's own `env` directory. What every one of them carries is the file
 * the interpreter writes when it creates the environment. Measured at one
 * consumer: five environments, 81,611 entries — half a tree that was over the
 * inspection ceiling and therefore never completely inspected at all.
 */
test('a python environment is skipped by its marker, and the same name without one is not', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, 'tools/env/lib'), { recursive: true });
  await writeFile(path.join(input.root, 'tools/env/pyvenv.cfg'), 'home = /usr\n');
  await writeFile(path.join(input.root, 'tools/env/lib/site.py'), 'x = 1\n');
  /* The control: the same name, no marker, so it is the repository's own. */
  await mkdir(path.join(input.root, 'src/env'), { recursive: true });
  await writeFile(path.join(input.root, 'src/env/config.ts'), 'export const x = 1;\n');

  const inventory = await inventoryRepository(input.root, REPOSITORY_INSPECTION_LIMITS);

  expect(inventory.entries.map((entry) => entry.path)).toContain('src/env/config.ts');
  expect(
    inventory.entries.map((entry) => entry.path).filter((p) => p.startsWith('tools/env')),
  ).toEqual([]);
});

/**
 * A nested clone is another repository's content, tracked by another history.
 *
 * Its own `.git` says so whatever the directory is called, and the root is never
 * a candidate — the check runs on directories the walk is about to enter, and
 * the checkout is not one of them. Measured at one consumer: about 21,000
 * entries in nested clones of other people's repositories.
 */
test('a nested repository is skipped by its own .git, and a plain directory is not', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, 'vendor/tool/.git'), { recursive: true });
  await writeFile(
    path.join(input.root, 'vendor/tool/.git/HEAD'),
    'ref: refs/heads/main\n',
  );
  await writeFile(path.join(input.root, 'vendor/tool/main.c'), 'int main(){}\n');
  /* The control: the same shape without a repository inside it. */
  await mkdir(path.join(input.root, 'vendor/own'), { recursive: true });
  await writeFile(path.join(input.root, 'vendor/own/main.c'), 'int main(){}\n');

  const inventory = await inventoryRepository(input.root, REPOSITORY_INSPECTION_LIMITS);

  expect(inventory.entries.map((entry) => entry.path)).toContain('vendor/own/main.c');
  expect(
    inventory.entries
      .map((entry) => entry.path)
      .filter((p) => p.startsWith('vendor/tool')),
  ).toEqual([]);
});

/**
 * PlatformIO's build output, told from a directory by the file it was built from.
 *
 * The same pair as cargo's, one tool over: measured at one consumer as about
 * 18,500 entries across thirteen of them.
 */
test('platformio output is skipped beside its ini, and a bare .pio is not', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, 'firmware/.pio/build'), { recursive: true });
  await writeFile(path.join(input.root, 'firmware/platformio.ini'), '[env]\n');
  await writeFile(path.join(input.root, 'firmware/.pio/build/app.elf'), 'ELF\n');
  /* The control: no ini beside it, so nothing says this is a build. */
  await mkdir(path.join(input.root, 'src/.pio'), { recursive: true });
  await writeFile(path.join(input.root, 'src/.pio/notes.md'), 'kept\n');

  const inventory = await inventoryRepository(input.root, REPOSITORY_INSPECTION_LIMITS);

  expect(inventory.entries.map((entry) => entry.path)).toContain('src/.pio/notes.md');
  expect(
    inventory.entries
      .map((entry) => entry.path)
      .filter((p) => p.startsWith('firmware/.pio')),
  ).toEqual([]);
});

/**
 * ESPHome's build output, whose evidence is a sibling of a shape rather than a
 * sibling with a name.
 *
 * The configuration file is named after the device, so there is nothing fixed to
 * look for — what makes a YAML file this tool's configuration is its top-level
 * `esphome:` key, and that is read rather than assumed. A `.esphome` beside YAML
 * declaring something else is inspected like any other directory, which is the
 * control below.
 */
test('esphome output is skipped beside a firmware config, and not beside other yaml', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, 'firmware/.esphome/build'), { recursive: true });
  await writeFile(
    path.join(input.root, 'firmware/sensor.yaml'),
    'esphome:\n  name: sensor\n',
  );
  await writeFile(path.join(input.root, 'firmware/.esphome/build/app.bin'), 'BIN\n');
  /* The control: yaml that is not a firmware configuration. */
  await mkdir(path.join(input.root, 'src/.esphome'), { recursive: true });
  await writeFile(path.join(input.root, 'src/config.yaml'), 'service:\n  name: api\n');
  await writeFile(path.join(input.root, 'src/.esphome/notes.md'), 'kept\n');

  const inventory = await inventoryRepository(input.root, REPOSITORY_INSPECTION_LIMITS);

  expect(inventory.entries.map((entry) => entry.path)).toContain('src/.esphome/notes.md');
  expect(
    inventory.entries
      .map((entry) => entry.path)
      .filter((p) => p.startsWith('firmware/.esphome')),
  ).toEqual([]);
});
