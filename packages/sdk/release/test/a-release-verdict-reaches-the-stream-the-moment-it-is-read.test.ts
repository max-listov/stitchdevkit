import { beforeAll, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { LauncherObservation } from '../src/artifact/launcher-evidence.ts';
import { observeLauncher } from '../src/artifact/launcher-guardian.ts';
import { ReleaseProgress, withReleaseProgress } from '../src/progress/progress-stream.ts';
import { observeDirectReleaseInvocation } from '../src/transports/launcher-observation.ts';
import { acceptedLauncher } from './fixtures/accepted-launcher.ts';
import { addLauncherGuardian } from './fixtures/launcher-artifact.ts';

const sha = 'a'.repeat(40);
const tempRoot = temporaryRoots({ lifetime: 'file' });
let compiledRoot = '';
beforeAll(async () => {
  compiledRoot = await tempRoot('launcher-bundle-');
  await addLauncherGuardian(compiledRoot, path.join(compiledRoot, 'runtime'));
});
const fixture = () => acceptedLauncher(tempRoot, compiledRoot, sha);

/*
 * A verdict the node wrote reaches the operator's stream as an event of its own the moment the
 * producer reads it, before the producer's work behind it (its cleanup, the end of the attempt), and
 * it carries how long the verdict had been written by the node's own clock, so no two machines'
 * clocks are compared.
 */
test('the verdict is recorded in the stream the moment it is read, with the delay on the node clock', async () => {
  const f = await fixture();
  const accepted = await observeLauncher(f.root, f.id, sha);
  const running: LauncherObservation = {
    ...accepted,
    alive: true,
    launcher: { ...accepted.launcher, state: 'launcher-starting', phase: 'engine' },
    engine: { state: 'running', stage: 'candidate' },
  };
  const failed: LauncherObservation = {
    ...running,
    engine: {
      state: 'failed',
      stage: 'candidate',
      failureDetail: 'ENOENT: no such file',
      finishedAt: '2026-11-12T07:28:32.497Z',
    },
    observedAt: '2026-11-12T07:28:33.627Z',
  };
  const file = path.join(await tempRoot('launcher-verdict-'), 'progress.ndjson');
  const lines: string[] = [];
  let now = 0;
  let reads = 0;
  let sleptAfterVerdict = false;
  const progress = new ReleaseProgress(file, f.id, {
    now: () => Date.parse('2026-11-12T07:28:30.000Z') + now,
    write: () => undefined,
  });
  await expect(
    withReleaseProgress(progress, () =>
      observeDirectReleaseInvocation({
        ...f,
        invocationId: f.id,
        sha,
        read: async () => [running, failed][reads++] ?? null,
        now: () => now,
        sleep: async (ms) => {
          if (reads >= 2) sleptAfterVerdict = true;
          now += ms;
        },
        report: (line) => lines.push(line),
      }),
    ),
  ).rejects.toThrow('engine-failed');
  progress.dispose();
  const events = (await readFile(file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  expect(events.filter((event) => event.kind === 'verdict')).toMatchObject([
    {
      kind: 'verdict',
      outcome: 'failed',
      line: '✗ release engine-failed',
      stage: 'candidate',
      lastCommand: null,
      nodeLagMs: 1130,
    },
  ]);
  /* The terminal line is the event's, as it always read. */
  expect(lines.at(-1)).toBe('✗ release engine-failed at stage candidate; no command ran');
  expect(reads).toBe(2);
  expect(sleptAfterVerdict).toBe(false);
});
