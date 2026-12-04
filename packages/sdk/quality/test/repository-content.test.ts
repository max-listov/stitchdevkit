import { expect, test } from 'bun:test';
import { mkdir, rename, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { repositoryContentFromPassport } from '../src/passport-content.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import {
  inspectRepositoryContent,
  verifyRepositoryContentReceipt,
} from '../src/repository-content.ts';
import type {
  RepositoryContentDeclaration,
  RepositoryContentFinding,
} from '../src/repository-content-contract.ts';
import type { RepositoryInventory } from '../src/repository-content-inventory.ts';
import { contentDigest } from '../src/repository-content-inventory.ts';
import { boundaryFindings } from '../src/repository-content-observations.ts';
import {
  createRepositoryContentFixture,
  layoutOf,
} from './repository-content-test-helpers.ts';

const tempRoot = temporaryRoots();
const fixture = () => createRepositoryContentFixture(tempRoot);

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

test('minimal client source passport without identity.policy accepts explicit caller policy and binds it in policyDigest while refusing conflicts', async () => {
  const input = await fixture();
  const { policy: _omitted, ...identityWithoutPolicy } = input.declaration.identity;
  const minimalClient = PassportSchema.parse({
    ...input.declaration,
    identity: identityWithoutPolicy,
    layout: {
      documentationRoots: {
        values: ['docs'],
        reason: 'pins the inspected documentation scope',
      },
      backlogRoots: [],
      surfaces: [
        { path: 'src', classification: 'deliverable' },
        { path: 'docs', classification: 'deliverable' },
      ],
    },
  });

  /* Without explicit policy, inspecting a passport lacking identity.policy fails closed. */
  expect(() => repositoryContentFromPassport(minimalClient)).toThrow(
    /explicit policy supplied by the caller/,
  );

  /* With explicit policy: 'client-source', content inspection succeeds and enforces client-source boundaries. */
  const clientReceipt = await inspectRepositoryContent({
    ...input,
    declaration: minimalClient,
    policy: 'client-source',
  });
  expect(clientReceipt.observations.contentBoundary.status).toBe('conforms');
  expect(
    await verifyRepositoryContentReceipt(
      { ...input, declaration: minimalClient, policy: 'client-source' },
      clientReceipt,
    ),
  ).toEqual(clientReceipt);

  /* Changing caller policy changes policyDigest and invalidates receipt verification. */
  const publicReceipt = await inspectRepositoryContent({
    ...input,
    declaration: minimalClient,
    policy: 'public-source',
  });
  expect(publicReceipt.policyDigest).not.toBe(clientReceipt.policyDigest);
  await expect(
    verifyRepositoryContentReceipt(
      { ...input, declaration: minimalClient, policy: 'public-source' },
      clientReceipt,
    ),
  ).rejects.toThrow(/stale or its observations differ/);

  /* Negative control: client-source policy still flags an internal surface as a violation. */
  const withInternal = PassportSchema.parse({
    ...minimalClient,
    layout: {
      ...minimalClient.layout,
      surfaces: [
        { path: 'src', classification: 'deliverable' },
        { path: 'docs', classification: 'internal' },
      ],
    },
  });
  const internalReceipt = await inspectRepositoryContent({
    ...input,
    declaration: withInternal,
    policy: 'client-source',
  });
  expect(internalReceipt.observations.contentBoundary.status).toBe('violation');

  /* Backward compatibility: when declaration already states policy, omitting or repeating the same policy yields identical policyDigest. */
  const baseline = await inspectRepositoryContent(input);
  const repeated = await inspectRepositoryContent({
    ...input,
    policy: input.declaration.identity.policy,
  });
  expect(repeated.policyDigest).toBe(baseline.policyDigest);

  /* Conflicting explicit policy against declared identity.policy OR source-derived own-private is refused. */
  expect(() =>
    repositoryContentFromPassport(input.declaration, { policy: 'public-source' }),
  ).toThrow(/disagrees with/);
  const privateFromSource = PassportSchema.parse({
    ...input.declaration,
    identity: identityWithoutPolicy,
    source: {
      repositoryId: 'example-source',
      policy: 'client-source',
      documentationRoot: 'docs',
    },
  });
  expect(() =>
    repositoryContentFromPassport(privateFromSource, { policy: 'client-source' }),
  ).toThrow(/disagrees with own-private/);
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
