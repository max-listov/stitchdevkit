import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { requireExitZero } from 'stitchdevkit';
import { z } from 'zod';
import { until } from '../../../../../test/fixtures/until.ts';
import type { createPm2Supervisor } from '../../src/adapters/index.ts';
import { isolatedPm2 } from './pm2-isolated.ts';

type Supervisor = ReturnType<typeof createPm2Supervisor>;

/** A stopped registration cannot assert that another live holder released an exclusive resource. */
export async function assertStoppedPrivateRuntimeRefused(input: {
  root: string;
  binary: string;
  name: string;
  supervisor: Supervisor;
  context: Parameters<Supervisor['activate']>[0];
  /** The release whose generation the stopped registration runs. */
  ownContext: Parameters<Supervisor['activate']>[0];
  activation: Parameters<Supervisor['activate']>[1];
}) {
  const isolated = isolatedPm2(input.root);
  const pm2 = isolated.run;
  const rows = isolated.rows;
  requireExitZero(
    await pm2(['restart', input.name, '--update-env'], { RUNTIME_KEY: '' }),
    'exercise compiled startup failure',
  );
  await until(async () => {
    const row = (await rows()).find((entry) => entry.name === input.name);
    return row?.pm2_env.exit_code === 64;
  });
  /*
   * The application exits at once and PM2 restarts it until it stops it. On a loaded machine the
   * restarts outran one `stop` and the row read `errored` a moment later, so the stop is repeated
   * until PM2 holds the registration as stopped: the case under test is a stopped one.
   */
  await until(async () => {
    requireExitZero(
      await pm2(['stop', input.name]),
      'retain failed stopped registration',
    );
    return (
      (await rows()).find((entry) => entry.name === input.name)?.pm2_env.status ===
      'stopped'
    );
  });
  const untrackedOutput = path.join(input.root, 'untracked-live.json');
  requireExitZero(
    await pm2(
      [
        'start',
        input.binary,
        '--name',
        'untracked-runtime',
        '--interpreter',
        'none',
        '--',
        untrackedOutput,
      ],
      {
        RUNTIME_KEY: 'untracked-runtime-control',
        DATABASE_URL: 'untracked-database-control',
        SERVICE_PORT: '31000',
      },
    ),
    'start independently live untracked holder',
  );
  await until(() => Bun.file(untrackedOutput).exists());
  const before = await input.supervisor.inspect(input.context);
  assert.equal(before[input.name]?.pid, 0);
  assert.equal(before[input.name]?.status, 'stopped');
  assert.equal(before[input.name]?.definitionCanonical, true);
  const beforeRows = await rows();
  const holder = beforeRows.find((entry) => entry.name === 'untracked-runtime');
  assert(holder && holder.pid > 0 && holder.pm2_env.status === 'online');
  const dump = path.join(isolated.home, 'dump.pm2');
  const beforeDump = await readFile(dump);
  /* The release refuses at admission, before anything a migration would move. */
  await assert.rejects(
    async () =>
      input.supervisor.assertActivatable?.(input.context, { stopping: [input.name] }),
    /pm2-stop-policy-generation-unproven/,
  );
  await assert.rejects(
    () =>
      input.supervisor.activate(input.context, {
        ...input.activation,
        before,
      }),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /pm2-stop-policy-generation-unproven/);
      const failure = z
        .object({
          name: z.literal('ProcessActivationFailure'),
          result: z.object({
            progress: z.object({
              predecessorStop: z.literal('not-attempted'),
              candidateStart: z.literal('not-attempted'),
              currentSwitch: z.literal('not-attempted'),
              activationCompleted: z.literal(false),
            }),
          }),
        })
        .parse(error);
      assert.equal(failure.result.progress.activationCompleted, false);
      return true;
    },
  );
  assert.deepEqual(await rows(), beforeRows);
  assert.deepEqual(await readFile(dump), beforeDump);
  assert.equal((await stat(dump)).mode & 0o777, 0o600);
  assert.equal((await stat(isolated.home)).mode & 0o777, 0o700);
  /* Another release does not own the stopped row and leaves it. */
  assert.deepEqual(
    await input.supervisor.retireStoppedCandidates?.(input.context, {
      processes: [input.name],
    }),
    [],
  );
  assert.deepEqual(await rows(), beforeRows);
  /* The release whose candidate it is removes it; the untracked live holder stays. */
  assert.deepEqual(
    await input.supervisor.retireStoppedCandidates?.(input.ownContext, {
      processes: [input.name],
    }),
    [input.name],
  );
  const afterRows = await rows();
  assert.equal(
    afterRows.some((entry) => entry.name === input.name),
    false,
  );
  const live = afterRows.find((entry) => entry.name === 'untracked-runtime');
  assert(live && live.pid === holder.pid && live.pm2_env.status === 'online');
  assert.equal((await stat(dump)).mode & 0o777, 0o600);
  await input.supervisor.assertActivatable?.(input.context, { stopping: [input.name] });
}
