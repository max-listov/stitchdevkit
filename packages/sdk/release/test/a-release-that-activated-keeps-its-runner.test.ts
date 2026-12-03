import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { acceptLauncher, runGuardedLauncher } from '../src/artifact/launcher-guardian.ts';
import { writeLauncherArtifact } from './fixtures/launcher-artifact.ts';

const sha = 'b'.repeat(40);
const tempRoot = temporaryRoots();

/**
 * A runner that answers the launcher's questions and then fails its command,
 * after switching `current` to this release or without touching it.
 */
function failingRunner(runtime: string, activates: boolean): string {
  return `
import { mkdirSync, symlinkSync } from 'node:fs';
const runtime = ${JSON.stringify(runtime)};
const command = process.argv[2];
if (command === 'lock-file') console.log(runtime + '/state/runtime/release.lock');
else if (command === 'lock-wait-seconds') console.log('1');
else if (command === 'runtime-root') console.log(runtime);
else if (command === 'launcher-settings') console.log(runtime + '/state/runtime/release.lock\\n1\\n' + runtime);
else {
  if (${activates}) {
    mkdirSync(runtime + '/releases/${sha}', { recursive: true });
    symlinkSync('releases/${sha}', runtime + '/current');
  }
  console.error('post-activation probe failed');
  process.exit(3);
}
`;
}

async function failedRun(activates: boolean) {
  // The launcher's approved absolute scratch boundary, as in the launcher tests.
  const artifact = await tempRoot.under('/tmp', 'stitchdevkit-release-launcher-');
  const runtime = await tempRoot('activated-runner-runtime-');
  const id = randomUUID();
  await writeLauncherArtifact(artifact, runtime, sha, failingRunner(runtime, activates));
  const root = await acceptLauncher(artifact, id, sha);
  const code = await runGuardedLauncher(root, id, sha, [
    '/bin/bash',
    path.join(artifact, 'release-launcher.sh'),
    '--detached',
    '--sha',
    sha,
    '--invocation-id',
    id,
    '--plan-file',
    path.join(artifact, 'release-plan.json'),
    '--source-bundle',
    path.join(artifact, 'source.bundle'),
  ]);
  return { code, runner: path.join(runtime, 'state/runtime/runners', sha) };
}

describe('a release that activated keeps its runner', () => {
  test('when its command fails after switching current, and the failure is still reported', async () => {
    const run = await failedRun(true);
    expect(run.code).not.toBe(0);
    expect(await readFile(path.join(run.runner, 'release-sha'), 'utf8')).toBe(`${sha}\n`);
    expect(await readFile(path.join(run.runner, 'checksums.sha256'), 'utf8')).toContain(
      'release-runner.js',
    );
  });

  test('and a command that failed before switching current leaves no runner behind', async () => {
    const run = await failedRun(false);
    expect(run.code).not.toBe(0);
    expect(
      await stat(run.runner).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });
});
