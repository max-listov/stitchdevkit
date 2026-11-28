import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';

const temporary = temporaryRoots();
const artifact = 'docs/evidence/captured/raw.md';
const raw = 'Captured input: docs/backlog/in-progress/2026-10-01-target.md\n';
const digest = createHash('sha256').update(raw).digest('hex');
const registry = 'data/artifacts.json';
const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');

async function fixture(files = [{ path: artifact, sha256: digest }]) {
  const root = await temporary('raw-artifact-');
  await mkdir(path.join(root, 'docs/evidence/captured'), { recursive: true });
  await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
  await mkdir(path.join(root, 'data'), { recursive: true });
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/fixture', project: 'fixture' },
      rules: { rawArtifactRegistry: registry },
    }),
  );
  await writeFile(path.join(root, artifact), raw);
  await writeFile(
    path.join(root, registry),
    JSON.stringify({ schemaVersion: 1, roots: ['docs/evidence'], files }),
  );
  await writeFile(
    path.join(root, 'docs/backlog/inbox/2026-10-01-target.md'),
    '---\nstatus: inbox\nupdated: 2026-10-01\n---\n',
  );
  return root;
}

test('exact raw bytes are observed without repair; neighboring authored prose stays enforceable', async () => {
  const root = await fixture();
  const file = path.join(root, artifact);
  const first = await inspectBacklogContract({ root });
  expect(first.findings).toEqual([]);
  expect(first.unsettleable).toContainEqual(
    expect.objectContaining({ file: artifact, reason: 'registered-raw-artifact' }),
  );
  expect(first.repairs.has(artifact)).toBe(false);
  const repaired = await runProcess(
    [process.execPath, cli, 'backlog', root, '--write'],
    process.cwd(),
  );
  expect(repaired.exitCode).toBe(0);
  expect(await readFile(file, 'utf8')).toBe(raw);
  await writeFile(path.join(root, 'docs/evidence/captured/authored.md'), raw);
  const second = await inspectBacklogContract({ root });
  expect(second.findings).toContainEqual(
    expect.objectContaining({
      file: 'docs/evidence/captured/authored.md',
      reason: 'stage-in-reference',
    }),
  );
});

test('a registry roots declaration alone grants no exemptions', async () => {
  const root = await fixture([]);
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toContainEqual(
    expect.objectContaining({ file: artifact, reason: 'stage-in-reference' }),
  );
});

test('digest mismatch and duplicate entries refuse instead of becoming green', async () => {
  for (const files of [
    [{ path: artifact, sha256: '0'.repeat(64) }],
    [
      { path: artifact, sha256: digest },
      { path: artifact, sha256: digest },
    ],
  ]) {
    const root = await fixture(files);
    await expect(inspectBacklogContract({ root })).rejects.toThrow(
      /raw-artifact-(digest-mismatch|duplicate)/,
    );
    const result = await runProcess(
      [process.execPath, cli, 'backlog', root],
      process.cwd(),
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('raw-artifact-');
  }
});

test('active tasks, authored roots and traversal cannot register as raw evidence', async () => {
  for (const target of [
    'docs/backlog/inbox/2026-10-01-target.md',
    'docs/research/raw.md',
    '../outside.md',
    'docs/evidence/../captured/raw.md',
  ]) {
    const root = await fixture([{ path: target, sha256: digest }]);
    await expect(inspectBacklogContract({ root })).rejects.toThrow();
  }
});

test('a file or parent symlink cannot expand the exact registry grant', async () => {
  for (const parent of [false, true]) {
    const root = await fixture();
    const link = 'docs/evidence/linked';
    const target = parent ? `${link}/raw.md` : 'docs/evidence/captured/link.md';
    await symlink(
      parent ? path.join(root, 'docs/evidence/captured') : path.join(root, artifact),
      path.join(root, parent ? link : target),
    );
    await writeFile(
      path.join(root, registry),
      JSON.stringify({ schemaVersion: 1, files: [{ path: target, sha256: digest }] }),
    );
    await expect(inspectBacklogContract({ root })).rejects.toThrow(
      'raw-artifact-file-not-regular',
    );
  }
});

test('the registry is an explicit bounded declaration and unavailable evidence refuses', async () => {
  const root = await fixture([
    { path: 'docs/evidence/captured/missing.md', sha256: digest },
  ]);
  await expect(inspectBacklogContract({ root })).rejects.toThrow();
  const text = await readFile(path.join(root, '.passport.json'), 'utf8');
  await writeFile(
    path.join(root, '.passport.json'),
    text.replace(
      '"rawArtifactRegistry":"data/artifacts.json"',
      '"rawArtifactRegistry":"../artifacts.json"',
    ),
  );
  await expect(inspectBacklogContract({ root })).rejects.toThrow();
});
