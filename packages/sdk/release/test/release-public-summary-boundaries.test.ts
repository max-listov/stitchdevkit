import { expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createDirectoryInbox } from 'stitchkit/application/directory-inbox';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseTransitionSchema } from '../../src/release-transition.ts';
import { readReleasePublicSummary } from '../src/transports/release-public-summary.ts';
import { publicSummaryFixture } from './fixtures/public-summary.ts';

const temporary = temporaryRoots();

test('a JavaScript transition declaration cannot silently lose its delivery or public choice', async () => {
  const root = await temporary('public-summary-config-');
  const script = path.join(root, 'config.js');
  await writeFile(
    script,
    `import { defineReleaseDeployConfig } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/contract/deploy-config.ts'))};
for (const publicSummary of ['commit-subject', 'none', undefined]) {
  try {
    defineReleaseDeployConfig({
      project: {}, projectRoot: ${JSON.stringify(root)},
      artifactRoot: ${JSON.stringify(root)}, runnerEntrypoint: ${JSON.stringify(path.join(root, 'runner.ts'))},
      releaseTransition: { publicSummary },
    });
    throw new Error('invalid declaration accepted');
  } catch (error) {
    if (!error.message.includes('releaseTransition.stateDirectory is required')) throw error;
    console.log(error.message);
  }
}`,
  );
  const result = await runProcess([process.execPath, script], root);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim().split('\n')).toHaveLength(3);
  expect(result.stdout).toContain('releaseTransition.stateDirectory is required');
});

test('both a failed Git exit and a thrown query preserve their internal cause only', async () => {
  const fixture = await publicSummaryFixture();
  const diagnostic = spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const input of [
      { ...fixture, sha: 'f'.repeat(40) },
      {
        ...fixture,
        config: {
          ...fixture.config,
          projectRoot: path.join(fixture.root, 'unreadable-source'),
        },
      },
    ]) {
      const summary = await readReleasePublicSummary(input);
      expect(summary).toEqual({ status: 'unavailable', reason: 'source-unavailable' });
      expect(JSON.stringify(summary)).not.toContain(fixture.root);
    }
    expect(diagnostic).toHaveBeenCalledTimes(2);
    expect(diagnostic.mock.calls[0]?.[2]).toBeInstanceOf(Error);
    expect(String(diagnostic.mock.calls[0]?.[2])).toContain('query failed (128)');
    expect(String(diagnostic.mock.calls[0]?.[2])).toContain('fatal:');
    expect(String(diagnostic.mock.calls[1]?.[2])).toContain('unreadable-source');
  } finally {
    diagnostic.mockRestore();
  }
});

test('a stalled origin query ends with unavailable instead of holding the rollback terminal', async () => {
  const fixture = await publicSummaryFixture();
  expect(
    (await readReleasePublicSummary({ ...fixture, command: 'rollback' })).status,
  ).toBe('available');
  const ssh = path.join(fixture.root, 'stalled-ssh');
  const started = path.join(fixture.root, 'ssh-started');
  await writeFile(
    ssh,
    `#!/usr/bin/env bash\nprintf started > '${started}'\nexec sleep 60\n`,
  );
  await chmod(ssh, 0o755);
  await git(fixture.projectRoot, 'config', 'core.sshCommand', ssh);
  await git(
    fixture.projectRoot,
    'remote',
    'set-url',
    'origin',
    'ssh://summary.invalid/repo',
  );
  const diagnostic = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const start = performance.now();
    expect(await readReleasePublicSummary({ ...fixture, command: 'rollback' })).toEqual({
      status: 'unavailable',
      reason: 'source-unavailable',
    });
    expect(performance.now() - start).toBeLessThan(15_000);
    expect(await readFile(started, 'utf8')).toBe('started');
    expect(diagnostic).toHaveBeenCalledTimes(1);
    expect(String(diagnostic.mock.calls[0]?.[2])).toContain('timeout');
  } finally {
    diagnostic.mockRestore();
  }
}, 20_000);

test('the directory inbox names retired schemas and preserves rejected v2/v3 bytes', async () => {
  const directory = await temporary('public-summary-inbox-');
  const current = ReleaseTransitionSchema.parse({
    schema: 'release-transition/v4',
    invocationId: 'current',
    command: 'deploy',
    outcome: 'verified',
    impact: 'new-version-serving',
    failedStage: null,
    summary: { status: 'none' },
    serviceAvailability: {
      status: 'not-measured',
      targetBindingStrategy: 'disruptive',
      interruptionMs: null,
    },
    product: { before: null, after: '1.0.0' },
    components: [],
    stages: ['activated', 'verified'],
    at: new Date().toISOString(),
  });
  const { summary: _summary, ...withoutSummary } = current;
  const legacy = JSON.stringify({ ...withoutSummary, schema: 'release-transition/v2' });
  const { serviceAvailability: _availability, ...withoutAvailability } = current;
  const previous = JSON.stringify({
    ...withoutAvailability,
    schema: 'release-transition/v3',
  });
  const seen: string[] = [];
  const resource = createDirectoryInbox({
    id: 'release-transition-inbox',
    directory,
    schema: ReleaseTransitionSchema,
    handle: ({ entry }) => void seen.push(entry.invocationId),
  });
  const { value: inbox } = await resource.start();
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, '001-v2.json'), legacy);
  await writeFile(path.join(directory, '002-v3.json'), previous);
  await writeFile(path.join(directory, '003-v4.json'), JSON.stringify(current));
  expect(await inbox.flush()).toBe(1);
  expect(seen).toEqual(['current']);
  expect(
    (await inbox.state()).rejected.toSorted((left, right) =>
      left.key.localeCompare(right.key),
    ),
  ).toMatchObject([
    {
      key: '001-v2.json',
      reason: 'invalid',
      detail: expect.stringContaining('release-transition-schema-refused'),
    },
    {
      key: '002-v3.json',
      reason: 'invalid',
      detail: expect.stringContaining('release-transition-schema-refused'),
    },
  ]);
  expect(await readFile(path.join(directory, 'rejected/001-v2.json'), 'utf8')).toBe(
    legacy,
  );
  expect(await readFile(path.join(directory, 'rejected/002-v3.json'), 'utf8')).toBe(
    previous,
  );
});
