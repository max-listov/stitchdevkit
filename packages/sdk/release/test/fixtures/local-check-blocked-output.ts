import { writeSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { until } from '../../../../../test/fixtures/until.ts';
import { runScratchRoot } from '../../../src/run-scratch-root.ts';
import {
  RUN_SCRATCH_OWNER_FILE,
  RunScratchOwnerSchema,
} from '../../../src/run-scratch-sweep.ts';
import { runLocalReleaseCheck } from '../../src/runner/local-check.ts';
import { boundReleaseProject } from './bound-release-project.ts';
import { indexBytes } from './local-check-index.ts';
import { createLoopbackDeployFixture } from './loopback-host.ts';

/** The local-check scratch directories owned by this process in the account's shared scratch root. */
async function ownLocalCheckScratches(): Promise<string[]> {
  const root = runScratchRoot();
  const names = await readdir(root).catch(
    // tolerates: scratch root absent before any local check has run.
    () => [],
  );
  const owned: string[] = [];
  for (const name of names) {
    if (!name.startsWith('devkit-local-check-')) continue;
    const raw = await readFile(
      path.join(root, name, RUN_SCRATCH_OWNER_FILE),
      'utf8',
    ).catch(
      // tolerates: sibling worker scratch removed or not yet stamped during concurrent tests.
      () => null,
    );
    if (!raw) continue;
    try {
      const owner = RunScratchOwnerSchema.parse(JSON.parse(raw));
      if (owner.pid === process.pid) owned.push(name);
    } catch {
      // tolerates: partial owner marker written by another worker mid-flight.
    }
  }
  return owned;
}

const [controlRoot] = process.argv.slice(2);
if (!controlRoot) throw new Error('fixture control root required');
const fixture = await createLoopbackDeployFixture();
const before = await indexBytes(fixture.projectRoot);
const beforeScratch = new Set(await ownLocalCheckScratches());
const lifetime = new AbortController();
const reason = new Error('fixture-native-sink-cancel');
const observe = setInterval(() => {
  if (Bun.file(path.join(controlRoot, 'cancel')).size > 0) lifetime.abort(reason);
}, 5);
try {
  const project = boundReleaseProject({
    ...fixture.config.project,
    commands: {
      ...fixture.config.project.commands,
      install: {
        executable: process.execPath,
        args: [
          '-e',
          `await Bun.write(${JSON.stringify(path.join(controlRoot, 'install-started'))}, String(process.pid));while(!await Bun.file(${JSON.stringify(path.join(controlRoot, 'transmit'))}).exists())await Bun.sleep(5);await Bun.write(Bun.stdout,'x'.repeat(8*1024*1024));await Bun.write(${JSON.stringify(path.join(controlRoot, 'after-output'))},'drained');setInterval(() => {}, 1_000);`,
        ],
      },
    },
    componentCommands: { gates: {}, builds: {} },
  });
  const running = runLocalReleaseCheck({
    project,
    projectRoot: fixture.projectRoot,
    signal: lifetime.signal,
  }).catch((error: unknown) => error);
  // An acquired real native scratch is the observed cancellation boundary.
  await until(
    async () => (await ownLocalCheckScratches()).some((name) => !beforeScratch.has(name)),
    10_000,
    'the check acquired its native scratch',
  );
  await Bun.write(path.join(controlRoot, 'scratch-acquired'), 'acquired');
  await until(
    () => Bun.file(path.join(controlRoot, 'install-started')).exists(),
    5_000,
    'native install did not start',
  );
  // Block forwarding after native startup, so cancellation must reap a real child.
  // The command announcement itself is now correctly awaited before startup.
  void process.stdout;
  try {
    const chunk = Buffer.alloc(65536, 120);
    for (;;) writeSync(1, chunk);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EAGAIN')
      throw error;
  }
  await Bun.write(path.join(controlRoot, 'sink-full'), 'full');
  await Bun.write(path.join(controlRoot, 'transmit'), 'transmit');
  const error = await running;
  const after = await indexBytes(fixture.projectRoot);
  const remaining = (await ownLocalCheckScratches()).filter(
    (name) => !beforeScratch.has(name),
  );
  await Bun.write(
    path.join(controlRoot, 'result.json'),
    JSON.stringify({
      reasonPreserved: error === reason,
      indexUnchanged: Buffer.from(before).equals(after),
      remaining,
    }),
  );
} finally {
  clearInterval(observe);
  lifetime.abort(reason);
  await rm(fixture.root, { recursive: true, force: true });
}
