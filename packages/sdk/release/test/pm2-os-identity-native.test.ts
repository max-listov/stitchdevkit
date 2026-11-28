import { expect, test } from 'bun:test';
import { chmod, chown, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { readApps, snapshots } from '../src/adapters/pm2-inspection.ts';
import { mutateProcesses } from '../src/adapters/pm2-mutation.ts';
import {
  assertPm2IdentityReady,
  assertPm2OsIdentity,
} from '../src/adapters/pm2-os-identity.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { RuntimeOsIdentitySchema } from '../src/contract/runtime-os-identity.ts';
import { runStageCommand } from '../src/engine/command.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { savePm2Dump } from '../src/supervisor/pm2-save.ts';
import { createReleaseFixture } from './project-fixture.ts';

const roots = temporaryRoots();

test('an explicit runtime identity cannot name root', () => {
  expect(RuntimeOsIdentitySchema.safeParse({ uid: 0, gid: 65534 }).success).toBeFalse();
  expect(RuntimeOsIdentitySchema.safeParse({ uid: 65534, gid: 0 }).success).toBeFalse();
});

testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.command('pm2'),
    needs.command('setpriv'),
    needs.command('getent'),
  ),
)(
  'native PM2 start, retained binding, save and resurrect keep non-root credentials and refuse writable code',
  async () => {
    const fixture = await createReleaseFixture();
    const root = await roots.shortRoot('pm2-credentials-');
    await chmod(root, 0o755);
    const releaseRoot = path.join(root, 'release');
    const stateRoot = path.join(root, 'state');
    const data = path.join(root, 'data');
    for (const directory of [releaseRoot, stateRoot, data]) await mkdir(directory);
    await chmod(releaseRoot, 0o755);
    await chmod(stateRoot, 0o755);
    await chown(data, 65534, 65534);
    const executable = path.join(releaseRoot, 'build-output');
    await writeFileExactMode(
      executable,
      '#!/bin/sh\necho ready > "$DATA_PATH/ready"\nexec /bin/sleep 300\n',
      { mode: 0o555 },
    );
    const declared = fixture.project.processes[0];
    if (!declared) throw new Error('Missing fixture process');
    const project = defineReleaseProject({
      ...fixture.project,
      processes: [
        {
          ...declared,
          osIdentity: { uid: 65534, gid: 65534 },
          statePathsEnv: { DATA_PATH: data },
        },
      ],
    });
    const context: ReleaseProcessContext = {
      project,
      sha: fixture.sha,
      releaseRoot,
      stateRoot,
      currentLink: path.join(root, 'current'),
    };
    const generation = createRuntimeGeneration(context, declared.name);
    await assertPm2IdentityReady(generation);
    await expect(
      assertPm2OsIdentity(
        process.pid,
        generation.process.osIdentity ?? { uid: 65534, gid: 65534 },
      ),
    ).rejects.toThrow('pm2-os-identity-differs');
    await chmod(executable, 0o777);
    await expect(assertPm2IdentityReady(generation)).rejects.toThrow(
      'pm2-runtime-code-writable',
    );
    await chmod(executable, 0o555);
    const previous = Bun.env.PM2_HOME;
    Bun.env.PM2_HOME = path.join(root, 'pm2');
    const pm2 = (args: string[]) =>
      runStageCommand({
        command: 'pm2',
        args,
        cwd: root,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 128 * 1024 }, exit: 'require-zero' },
        timeoutMs: 20_000,
      });
    try {
      const bindings = {
        [declared.name]: {
          sha: fixture.sha,
          releaseRoot,
          outputs: {},
          runtimeGeneration: generation,
        },
      };
      const verify = async () => {
        await until(
          async () =>
            (await readApps(project)).some(
              (app) => app.pid > 0 && app.pm2_env.status === 'online',
            ),
          10_000,
          'PM2 credential fixture online',
        );
        const actual = await snapshots(context, await readApps(project));
        expect(actual[declared.name]?.definitionCanonical).toBeTrue();
        expect(await readFile(path.join(data, 'ready'), 'utf8')).toContain('ready');
      };
      await mutateProcesses({
        privateEnvironment: {},
        context,
        bindings,
        actions: { [declared.name]: 'reconcile' },
        registeredNames: new Set(),
      });
      await verify();
      await mutateProcesses({
        privateEnvironment: {},
        context,
        bindings,
        actions: { [declared.name]: 'reconcile' },
        registeredNames: new Set([declared.name]),
      });
      await verify();
      await savePm2Dump(context.stateRoot);
      const legacy = createRuntimeGeneration(
        { ...context, project: fixture.project },
        declared.name,
      );
      await expect(
        mutateProcesses({
          privateEnvironment: {},
          context,
          bindings: {
            [declared.name]: {
              sha: fixture.sha,
              releaseRoot,
              outputs: {},
              runtimeGeneration: legacy,
            },
          },
          actions: { [declared.name]: 'reconcile' },
          registeredNames: new Set([declared.name]),
        }),
      ).rejects.toThrow('pm2-runtime-identity-cutover-refused');
      await verify();
      await pm2(['kill']);
      await pm2(['resurrect']);
      await verify();
      const privateFile = path.join(root, 'neighbor-secret');
      await writeFileExactMode(privateFile, 'synthetic-private-canary', { mode: 0o600 });
      await expect(
        runStageCommand({
          command: 'setpriv',
          args: [
            '--reuid=65534',
            '--regid=65534',
            '--clear-groups',
            '--',
            'cat',
            privateFile,
          ],
          cwd: '/',
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 1024 }, exit: 'require-zero' },
          timeoutMs: 10_000,
        }),
      ).rejects.toThrow();
    } finally {
      await pm2(['kill']);
      if (previous === undefined) delete Bun.env.PM2_HOME;
      else Bun.env.PM2_HOME = previous;
    }
  },
  60_000,
);
