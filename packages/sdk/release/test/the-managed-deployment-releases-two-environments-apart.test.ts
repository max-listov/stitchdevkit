import { describe, expect } from 'bun:test';
import { readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import {
  RECIPE_APPLICATION_ID,
  RecipePm2RowsSchema,
} from './fixtures/managed-recipe-host.ts';
import {
  createTwoEnvironmentRecipeHost,
  recipeHttpApplicationSource,
} from './fixtures/managed-two-env-recipe-host.ts';

/*
 * Production and stage of one application released to one node by the managed deployment's own
 * runners, each in its own PM2 process, port and runtime root, and stage rolled back alone.
 *
 * It stood in `the-managed-deployment-recipe-runs-as-written.test.ts` beside the recipe, and the
 * native lane runs the tests of one file one after another: the file took 163 s of a whole gate
 * run (67 s of recipe, 81 s of this), the longest file of its lane, which ends with its longest
 * file. It shares nothing with the recipe but its fixtures: its own PM2 home, its own host.
 */

const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    Bun.which('pm2') ? null : 'pm2 on PATH',
  ),
);
const tempRoot = temporaryRoots({ lifetime: 'file' });

describe('the managed deployment recipe', () => {
  nativeTest(
    'releases production and stage of one application on one node and rolls back stage without touching production',
    async () => {
      const twoEnvPm2Home = await tempRoot('pm2-two-env-');
      await runProcess(['pm2', 'ping'], process.cwd(), {
        environmentWith: { PM2_HOME: twoEnvPm2Home },
        leaves: 'the isolated PM2 daemon for the two-environment test, killed in finally',
      });
      try {
        const host = await createTwoEnvironmentRecipeHost({
          tempRoot,
          pm2Home: twoEnvPm2Home,
        });
        const runChecked = async (argv: [string, ...string[]]) => {
          const result = await runProcess(argv, host.projectRoot, {
            environmentWith: host.environment,
            timeoutMs: 600_000,
            maxOutputBytes: 16 * 1024 * 1024,
          });
          if (result.exitCode !== 0)
            throw new Error(
              `command failed (${result.exitCode}): ${argv.join(' ')}\n${result.stdout}\n${result.stderr}`,
            );
          return result.stdout;
        };
        const servingOf = async (runtimeRoot: string) =>
          path.basename(await readlink(path.join(runtimeRoot, 'current')));
        const pm2Rows = async () =>
          RecipePm2RowsSchema.parse(
            JSON.parse(
              await requireProcess(['pm2', 'jlist'], host.root, {
                environmentWith: { PM2_HOME: twoEnvPm2Home },
              }),
            ),
          );
        const onlineRow = async (name: string, runtimeRoot: string, sha: string) => {
          const rows = (await pm2Rows()).filter((row) => row.name === name);
          expect(rows).toHaveLength(1);
          expect(rows[0]?.pm2_env.status).toBe('online');
          expect(rows[0]?.pm2_env.pm_cwd).toBe(path.join(runtimeRoot, 'releases', sha));
          expect(typeof rows[0]?.pid).toBe('number');
          return rows[0]?.pid ?? -1;
        };
        const HttpHealthSchema = z.object({
          revision: z.string(),
          environment: z.string(),
          pid: z.number(),
        });
        const readHealth = async (port: number, expectedRevision: string) => {
          const url = ['http:', '', `127.0.0.1:${port}`, 'health'].join('/');
          return untilRead(
            async () => {
              // tolerates: listener startup window right after PM2 activation.
              const response = await fetch(url).catch(() => null);
              if (!response?.ok) return null;
              // tolerates: partial response body during process reload.
              const body = await response.json().catch(() => null);
              const parsed = HttpHealthSchema.safeParse(body);
              return parsed.success ? parsed.data : null;
            },
            (health): health is z.infer<typeof HttpHealthSchema> =>
              health !== null && health.revision === expectedRevision,
            15_000,
            `${url} answering revision ${expectedRevision}`,
          );
        };
        const StatusRowSchema = z.object({
          rows: z
            .array(
              z.object({
                selector: z.string(),
                state: z.string(),
                pid: z.number().nullable(),
                releaseSha: z.string().nullable(),
              }),
            )
            .length(1),
        });
        const statusOf = async (selector: string) =>
          StatusRowSchema.parse(
            JSON.parse(await runChecked([host.apps, 'status', selector, '--json'])),
          ).rows[0];

        /* 1: release rev 1 to both production and stage on the same node. */
        const sha1 = await host.headOfCleanTree();
        await runChecked(['bun', 'scripts/release/runner.ts', 'deploy']);
        await runChecked(['bun', 'scripts/release/stage-runner.ts', 'deploy']);

        /* 2: both run independently in PM2, serve distinct ports, and appear in apps status. */
        expect(await servingOf(host.production.runtimeRoot)).toBe(sha1);
        expect(await servingOf(host.stage.runtimeRoot)).toBe(sha1);
        const prodPid1 = await onlineRow(
          host.production.processName,
          host.production.runtimeRoot,
          sha1,
        );
        const stagePid1 = await onlineRow(
          host.stage.processName,
          host.stage.runtimeRoot,
          sha1,
        );
        expect(prodPid1).not.toBe(stagePid1);
        expect(await readHealth(host.production.port, 'first')).toEqual({
          revision: 'first',
          environment: 'production',
          pid: prodPid1,
        });
        expect(await readHealth(host.stage.port, 'first')).toEqual({
          revision: 'first',
          environment: 'stage',
          pid: stagePid1,
        });

        const ambiguous = await runProcess(
          [host.apps, 'status', RECIPE_APPLICATION_ID],
          host.projectRoot,
          { environmentWith: host.environment, timeoutMs: 60_000 },
        );
        expect(ambiguous.exitCode).toBe(2);
        expect(`${ambiguous.stdout}\n${ambiguous.stderr}`).toContain('ambiguous-target');

        expect(await statusOf(host.production.selector)).toMatchObject({
          selector: host.production.selector,
          state: 'running',
          pid: prodPid1,
          releaseSha: sha1,
        });
        expect(await statusOf(host.stage.selector)).toMatchObject({
          selector: host.stage.selector,
          state: 'running',
          pid: stagePid1,
          releaseSha: sha1,
        });

        /* 3: advance both production and stage to rev 2. */
        const sha2 = await host.commit(
          recipeHttpApplicationSource('second'),
          'second two-env release',
        );
        await runChecked(['bun', 'scripts/release/runner.ts', 'deploy']);
        await runChecked(['bun', 'scripts/release/stage-runner.ts', 'deploy']);
        expect(await servingOf(host.production.runtimeRoot)).toBe(sha2);
        expect(await servingOf(host.stage.runtimeRoot)).toBe(sha2);
        const prodPid2 = await onlineRow(
          host.production.processName,
          host.production.runtimeRoot,
          sha2,
        );
        const stagePid2 = await onlineRow(
          host.stage.processName,
          host.stage.runtimeRoot,
          sha2,
        );
        expect(await readHealth(host.production.port, 'second')).toEqual({
          revision: 'second',
          environment: 'production',
          pid: prodPid2,
        });
        expect(await readHealth(host.stage.port, 'second')).toEqual({
          revision: 'second',
          environment: 'stage',
          pid: stagePid2,
        });

        /* 4: roll back ONLY stage to rev 1. */
        await runChecked([
          'bun',
          'scripts/release/stage-runner.ts',
          'deploy',
          '--rollback',
          sha1,
        ]);

        /* 5: stage is back on rev 1 with a new PID; production is completely untouched. */
        expect(await servingOf(host.stage.runtimeRoot)).toBe(sha1);
        const stageRolledBackPid = await onlineRow(
          host.stage.processName,
          host.stage.runtimeRoot,
          sha1,
        );
        expect(stageRolledBackPid).not.toBe(stagePid2);
        expect(await readHealth(host.stage.port, 'first')).toEqual({
          revision: 'first',
          environment: 'stage',
          pid: stageRolledBackPid,
        });
        expect(await statusOf(host.stage.selector)).toMatchObject({
          selector: host.stage.selector,
          state: 'running',
          pid: stageRolledBackPid,
          releaseSha: sha1,
        });

        expect(await servingOf(host.production.runtimeRoot)).toBe(sha2);
        expect(
          await onlineRow(host.production.processName, host.production.runtimeRoot, sha2),
        ).toBe(prodPid2);
        expect(await readFile(host.production.stateSentinel, 'utf8')).toBe(
          'prod-state-intact\n',
        );
        expect(await statusOf(host.production.selector)).toMatchObject({
          selector: host.production.selector,
          state: 'running',
          pid: prodPid2,
          releaseSha: sha2,
        });
        expect(await readHealth(host.production.port, 'second')).toEqual({
          revision: 'second',
          environment: 'production',
          pid: prodPid2,
        });
      } finally {
        await runProcess(['pm2', 'kill'], process.cwd(), {
          environmentWith: { PM2_HOME: twoEnvPm2Home },
        });
      }
    },
    900_000,
  );
});
