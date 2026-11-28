import { writeSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { until } from '../../../../../test/fixtures/until.ts';
import { runScratchRoot } from '../../../src/run-scratch-root.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { runLocalReleaseCheck } from '../../src/runner/local-check.ts';
import { indexBytes } from './local-check-index.ts';
import { createLoopbackDeployFixture } from './loopback-host.ts';

/** The run directories a check takes, in the account's one scratch root. */
const scratchNames = () => readdir(runScratchRoot()).catch(() => []);

const [controlRoot] = process.argv.slice(2);
if (!controlRoot) throw new Error('fixture control root required');
const fixture = await createLoopbackDeployFixture();
const before = await indexBytes(fixture.projectRoot);
const beforeScratch = new Set(await scratchNames());
const lifetime = new AbortController();
const reason = new Error('fixture-native-sink-cancel');
const observe = setInterval(() => {
  if (Bun.file(path.join(controlRoot, 'cancel')).size > 0) lifetime.abort(reason);
}, 5);
try {
  const project = defineReleaseProject({
    ...fixture.config.project,
    commands: {
      ...fixture.config.project.commands,
      install: {
        executable: process.execPath,
        args: [
          '-e',
          `await Bun.write(${JSON.stringify(path.join(controlRoot, 'install-started'))}, String(process.pid));while(!await Bun.file(${JSON.stringify(path.join(controlRoot, 'transmit'))}).exists())await Bun.sleep(5);await Bun.write(Bun.stdout,'x'.repeat(8*1024*1024));await Bun.write(${JSON.stringify(path.join(controlRoot, 'after-output'))},'drained');await new Promise(()=>{});`,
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
    async () =>
      (await scratchNames()).some(
        (name) => name.startsWith('devkit-local-check-') && !beforeScratch.has(name),
      ),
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
  const remaining = (await scratchNames()).filter(
    (name) => name.startsWith('devkit-local-check-') && !beforeScratch.has(name),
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
