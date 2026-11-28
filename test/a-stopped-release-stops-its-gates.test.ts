import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readTextOrNull } from 'stitchdevkit';
import { stopRunEnvelopeScope } from 'stitchdevkit/release';
import { admitRun } from '../packages/sdk/release/src/run/admission.ts';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import { spawnUnderTest, stopProcessGroup, streamText } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import { until, untilRead } from './fixtures/until.ts';

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('sudo')),
);
const roots = temporaryRoots();

for (const termination of [
  'SIGTERM',
  'SIGINT',
  'SIGHUP',
  'parent-SIGKILL',
  'ancestor-SIGKILL',
]) {
  nativeTest(
    `a release closes its real gate scope before returning its stands after ${termination}`,
    async () => {
      const root = await roots('release-signal-scope-');
      const ready = path.join(root, 'ready');
      const cleaned = path.join(root, 'cleaned');
      const restored = path.join(root, 'restored');
      const nextCommand = path.join(root, 'next-command');
      const admissions = path.join(root, 'admissions');
      const callersFile = path.join(root, 'callers.json');
      const recordFile = path.join(root, 'gate-scope.json');
      const unit = `devkit-run-${randomUUID().replaceAll('-', '').slice(0, 12)}.scope`;
      const script = path.join(root, 'controller.ts');
      const source = (file: string) =>
        JSON.stringify(path.join(import.meta.dir, '..', file));
      await writeFile(
        script,
        `
import { writeFile } from 'node:fs/promises';
import { runInRecordedScope } from ${source('scripts/gate-scope.ts')};
import { runHostCommand } from ${source('scripts/release-transaction/host-command.ts')};
import { pauseForRelease } from ${source('packages/sdk/release/src/node/memory/stand-pause.ts')};
import { runWithinReleaseLifetime } from ${source('scripts/release-transaction/lifetime.ts')};
process.exitCode = await runWithinReleaseLifetime(async (signal) => {
if (${termination === 'ancestor-SIGKILL'}) {
  if (!Bun.env.DEVKIT_RELEASE_CALLERS) throw new Error('Upstream native callers did not cross sudo');
  await writeFile(${JSON.stringify(callersFile)}, Bun.env.DEVKIT_RELEASE_CALLERS);
}
await pauseForRelease({
  records: ${JSON.stringify(path.join(root, 'pauses'))}, report: () => {},
  memory: { schema: 'release-memory/v1', pausePm2: [{ name: 'test-stand', reason: 'fixture' }] },
  pm2: { online: async () => ['test-stand'], held: async () => ['test-stand'], stop: async () => {},
    start: async () => writeFile(${JSON.stringify(restored)}, String(await Bun.file(${JSON.stringify(cleaned)}).exists())) }
});
await runInRecordedScope({
  recordFile: ${JSON.stringify(recordFile)}, scope: { unit: ${JSON.stringify(unit)}, manager: 'system' },
  action: () => runHostCommand({
    argv: [${JSON.stringify(process.execPath)}, '-e', ${JSON.stringify(`import { admitRun } from ${source('packages/sdk/release/src/run/admission.ts')}; const place = await admitRun({ stateRoot: ${JSON.stringify(admissions)}, concurrentRuns: 1, label: 'signal-fixture-gates' }); if(place.status !== 'admitted') throw new Error(place.reason); await Bun.write(${JSON.stringify(ready)}, String(process.pid));setInterval(()=>{},1000);`)}],
    user: 'root', wrapper: ['systemd-run', '--system', '--scope', '--quiet', '--unit=${unit}'],
    cwd: ${JSON.stringify(root)}, timeoutMs: 30000, signal
  })
}).finally(() => writeFile(${JSON.stringify(cleaned)}, 'closed'));
await writeFile(${JSON.stringify(nextCommand)}, 'started');
throw new Error('interrupted release must not start its next command');
});
`,
      );
      if (termination === 'ancestor-SIGKILL') {
        await writeFile(
          path.join(root, 'package.json'),
          JSON.stringify({
            scripts: { release: 'bun outer.ts', 'release:publish': 'bun controller.ts' },
          }),
        );
        await writeFile(
          path.join(root, 'outer.ts'),
          `
import { runTerminalCommand } from ${source('packages/sdk/src/index.ts')};
import { releaseCommandEnvironment } from ${source('scripts/release-transaction/lifetime.ts')};
import { releaseStages } from ${source('scripts/release-command.ts')};
const stage = releaseStages({ version: '0.1.0', candidateSha: 'a'.repeat(40), branch: 'main', gatesOnly: true }).find(stage => stage.name === 'gates');
if (!stage) throw new Error('Gate stage absent');
const [executable, ...args] = stage.command;
if (!executable) throw new Error('Gate executable absent');
process.exitCode = await runTerminalCommand({ argv: [executable, ...args], environment: await releaseCommandEnvironment() });
`,
        );
      }
      const argv =
        termination === 'ancestor-SIGKILL'
          ? [process.execPath, 'run', 'release']
          : termination === 'parent-SIGKILL'
            ? [
                '/bin/sh',
                '-c',
                '"$1" "$2" & wait',
                'release-wrapper',
                process.execPath,
                script,
              ]
            : [process.execPath, script];
      const controller = spawnUnderTest(argv, {
        cwd: root,
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const stderr = streamText(controller.stderr);
      try {
        await until(
          () => Bun.file(ready).exists(),
          10000,
          'gate payload started in its scope',
        );
        if (termination === 'ancestor-SIGKILL') {
          expect(JSON.parse(await readFile(callersFile, 'utf8'))).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                pid: controller.pid,
                instance: expect.any(Object),
              }),
            ]),
          );
        }
        const signal =
          termination === 'SIGINT'
            ? 'SIGINT'
            : termination === 'SIGHUP'
              ? 'SIGHUP'
              : termination.endsWith('SIGKILL')
                ? 'SIGKILL'
                : 'SIGTERM';
        controller.kill(signal);
        expect(await controller.exited).toBe(
          termination === 'SIGINT'
            ? 130
            : termination === 'SIGHUP'
              ? 129
              : termination.endsWith('SIGKILL')
                ? 137
                : 143,
        );
        const closedBeforeRestore = await untilRead(
          () => readTextOrNull(restored),
          (value) => value === 'true' || value === 'false',
          10000,
          'the released caller reports whether its gate was closed before restoring stands',
        );
        expect(closedBeforeRestore).toBe('true');
        expect(await Bun.file(recordFile).exists()).toBe(false);
        expect(await Bun.file(nextCommand).exists()).toBe(false);
        const pid = Number(await readFile(ready, 'utf8'));
        expect(await Bun.file(`/proc/${pid}/stat`).exists()).toBe(false);
        const next = await admitRun({
          stateRoot: admissions,
          concurrentRuns: 1,
          label: 'after-signal',
        });
        expect(next.status).toBe('admitted');
        if (next.status === 'admitted') await next.release();
      } catch (error) {
        await stopProcessGroup(controller);
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}\ncontroller stderr:\n${await stderr}`,
          { cause: error },
        );
      } finally {
        await stopProcessGroup(controller);
        expect((await stopRunEnvelopeScope({ unit, manager: 'system' })).status).not.toBe(
          'unstoppable',
        );
      }
    },
    20000,
  );
}
