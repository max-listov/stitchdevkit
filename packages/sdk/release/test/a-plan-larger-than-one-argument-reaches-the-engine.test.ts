import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { acceptLauncher, runGuardedLauncher } from '../src/artifact/launcher-guardian.ts';
import { writeLauncherArtifact } from './fixtures/launcher-artifact.ts';

const sha = 'c'.repeat(40);
const tempRoot = temporaryRoots();

/*
 * Linux bounds one argument at 128 KiB (`MAX_ARG_STRLEN`). A plan of a large component graph is
 * larger, and passed as a value it stopped the launcher with `Argument list too long` before the
 * engine started; the launcher hands the verified file over instead.
 */
test('a plan larger than one argument reaches the engine as its file', async () => {
  const artifact = await tempRoot.under('/tmp', 'stitchdevkit-release-launcher-');
  const runtime = await tempRoot('large-plan-runtime-');
  const id = randomUUID();
  const plan = JSON.stringify({ padding: 'x'.repeat(200 * 1024) });
  const runner = `
import { readFileSync, writeFileSync } from 'node:fs';
const runtime = ${JSON.stringify(runtime)};
const command = process.argv[2];
if (command === 'lock-file') console.log(runtime + '/state/runtime/release.lock');
else if (command === 'lock-wait-seconds') console.log('1');
else if (command === 'runtime-root') console.log(runtime);
else if (command === 'launcher-settings') console.log(runtime + '/state/runtime/release.lock\\n1\\n' + runtime);
else {
  const args = process.argv.slice(2);
  const file = args[args.indexOf('--plan-file') + 1];
  writeFileSync(runtime + '/received-plan', readFileSync(file));
  writeFileSync(runtime + '/received-args', JSON.stringify(args));
}
`;
  await writeLauncherArtifact(artifact, runtime, sha, runner, undefined, plan);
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
  expect(code).toBe(0);
  expect(await readFile(path.join(runtime, 'received-plan'), 'utf8')).toBe(plan);
  const args: string[] = JSON.parse(
    await readFile(path.join(runtime, 'received-args'), 'utf8'),
  );
  expect(args).not.toContain('--plan');
  expect(Math.max(...args.map((arg) => arg.length))).toBeLessThan(4096);
});
