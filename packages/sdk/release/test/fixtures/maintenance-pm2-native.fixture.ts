import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from 'stitchdevkit';
import { z } from 'zod';
import { git } from '../../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../../test/fixtures/until.ts';
import { Pm2StopPolicyRetirementSchema } from '../../src/adapters/pm2-stop-policy-retirement-contract.ts';
import { DatabaseMaintenanceEvidenceSchema } from '../../src/engine/database-evidence-schema.ts';
import { ReleaseAttemptSchema } from '../../src/engine/outcome-schema.ts';
import { parsePm2Jlist } from '../../src/foreign-text/pm2.ts';
import { ProcessActivationEvidenceSchema } from '../../src/process/process-activation.ts';
import {
  assertFixtureBrowserAlive,
  assertFixtureBrowserReleased,
  assertFixtureWriterAlive,
  stopMaintenanceFixtureChildren,
} from './maintenance-pm2-children.ts';
import {
  MAINTENANCE_PM2_NAMES,
  MaintenancePm2ConfigSchema,
} from './maintenance-pm2-config.ts';
import {
  maintenanceFailureHead,
  maintenancePm2Diagnostics,
} from './maintenance-pm2-diagnostics.ts';
import { createMaintenancePm2Fixture } from './maintenance-pm2-project.ts';
import { buildNextPm2App, installedNext } from './next-pm2-app.ts';
import { assertPm2DaemonApart } from './pm2-daemon-in-own-scope.ts';

const roots = temporaryRoots();
const SqliteRowsSchema = z.array(
  z.object({ id: z.number(), value: z.string(), version: z.number().optional() }),
);
async function command(
  args: [string, ...string[]],
  environmentWith: Record<string, string> = {},
) {
  const result = await runProcess(args, process.cwd(), {
    environmentWith,
    timeoutMs: 15000,
  });
  if (result.exitCode !== 0)
    throw new Error(`${args[0]} failed: ${result.stdout}\n${result.stderr}`);
  return result;
}
test('the real producer quiesce and SQL lifecycle preserves exact predecessor stop evidence', async () => {
  const root = await roots('maintenance-pm2-suite-');
  const template = path.join(root, 'next');
  await buildNextPm2App(template);
  const binary = path.join(root, 'runner');
  const compiled = await runProcess(
    [
      process.execPath,
      'build',
      '--compile',
      path.join(import.meta.dir, 'maintenance-pm2-cli.ts'),
      '--outfile',
      binary,
    ],
    process.cwd(),
    { timeoutMs: 90000 },
  );
  if (compiled.exitCode !== 0) throw new Error(compiled.stderr);
  const runnerSha256 = await fileSha256(binary);
  await command(['pm2', 'ping']);
  /* The runner started the daemon beside this test's cgroup (`pm2-daemon-in-own-scope.ts`). */
  const pm2Home = Bun.env.PM2_HOME;
  if (!pm2Home)
    throw new Error('The maintenance fixture requires the PM2_HOME of its runner');
  await assertPm2DaemonApart(pm2Home);
  const allCases = MaintenancePm2ConfigSchema.shape.fault.options;
  const selectedCases =
    Bun.env.DEVKIT_MAINTENANCE_PM2_CASES === undefined
      ? allCases
      : z
          .array(MaintenancePm2ConfigSchema.shape.fault)
          .min(1)
          .parse(JSON.parse(Bun.env.DEVKIT_MAINTENANCE_PM2_CASES));
  for (const fault of selectedCases) {
    const configFault = MaintenancePm2ConfigSchema.shape.fault.parse(fault);
    const f = await createMaintenancePm2Fixture(template, configFault);
    const invoke = (sha: string, commandName: string) =>
      runProcess(
        [
          binary,
          commandName,
          '--sha',
          sha,
          '--plan',
          JSON.stringify(f.config.plan),
          '--runner-sha256',
          runnerSha256,
          '--transport-run-id',
          'maintenance-pm2-native',
          '--invocation-id',
          crypto.randomUUID(),
        ],
        process.cwd(),
        {
          environmentWith: {
            DEVKIT_FIXTURE_CONFIG: f.configFile,
            DEVKIT_FIXTURE_BUN: process.execPath,
            /* The operator's shell: PM2 must not hand it to an app the release starts. */
            DEVKIT_CALLER_ONLY: 'operator-shell',
          },
          timeoutMs: 65000,
        },
      );
    /* What the engine answered the transition, so a failure says it first. */
    let answered: { stdout: string; stderr: string } | null = null;
    try {
      console.log(
        JSON.stringify({
          maintenancePm2Start: fault,
          backendPort: f.config.backendPort,
          webPort: f.config.webPort,
        }),
      );
      const bootstrap = await invoke(f.config.oldSha, 'bootstrap');
      if (bootstrap.exitCode !== 0)
        throw new Error(`bootstrap ${fault}: ${bootstrap.stdout}\n${bootstrap.stderr}`);
      const oldMetadataFile = path.join(
        f.runtimeRoot,
        'releases',
        f.config.oldSha,
        '.release.json',
      );
      const oldMetadata = await readFile(oldMetadataFile, 'utf8');
      const oldActivation = z
        .object({ processActivation: ProcessActivationEvidenceSchema })
        .parse(JSON.parse(oldMetadata)).processActivation;
      const originalWeb = oldActivation.after['maintenance-web'];
      if (!originalWeb) throw new Error('Original Next generation was not captured');
      await writeFile(path.join(f.publisherRoot, 'candidate.txt'), 'new candidate\n');
      await git(f.publisherRoot, 'add', 'candidate.txt');
      await git(f.publisherRoot, 'commit', '-m', 'candidate maintenance transition');
      await git(f.publisherRoot, 'push');
      const sha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
      await writeFile(f.configFile, JSON.stringify({ ...f.config, sha }));
      if (fault === 'pre-stopped') await command(['pm2', 'stop', 'maintenance-web']);
      const started = Date.now();
      const deployed = await invoke(sha, 'auto');
      answered = deployed;
      const elapsedMs = Date.now() - started;
      const events = (await readFile(f.config.eventsFile, 'utf8')).trim().split('\n');
      const attempt = ReleaseAttemptSchema.parse(
        JSON.parse(
          await readFile(path.join(f.stateRoot, 'runtime/attempt.json'), 'utf8'),
        ),
      );
      const database = new Database(f.config.databaseFile, { readonly: true });
      const migrations = z
        .array(z.object({ name: z.string() }))
        .parse(database.query('SELECT name FROM migrations').all());
      const rows = SqliteRowsSchema.parse(
        database.query('SELECT * FROM entries ORDER BY id').all(),
      );
      database.close();
      expect(await readFile(oldMetadataFile, 'utf8')).toBe(oldMetadata);
      if (fault === 'none' || fault === 'lifecycle' || fault === 'browser') {
        if (deployed.exitCode !== 0) {
          const drift = await git(
            path.join(f.runtimeRoot, 'releases', sha),
            'status',
            '--porcelain',
            '--untracked-files=all',
          );
          throw new Error(
            `candidate: ${deployed.stdout}\n${deployed.stderr}\nworktree drift: ${drift}`,
          );
        }
        const maintenance = DatabaseMaintenanceEvidenceSchema.parse(
          JSON.parse(
            await readFile(
              path.join(f.stateRoot, 'runtime/database-maintenance', `${sha}.json`),
              'utf8',
            ),
          ),
        );
        expect(maintenance.status).toBe('exited');
        if (fault === 'browser') {
          const originalBackend = oldActivation.after['maintenance-backend'];
          if (!originalBackend || !maintenance.processQuiescence)
            throw new Error('Browser native checkpoint missing');
          await assertFixtureBrowserReleased(
            f.stateRoot,
            originalBackend.pid,
            maintenance.processQuiescence,
          );
        }
        expect(maintenance.interruptionMs).toBeGreaterThan(0);
        expect(attempt.availability, JSON.stringify(attempt.availability)).toMatchObject({
          status: 'measured',
          resolution: { sampleIntervalMs: 500 },
        });
        expect(attempt.availability.interruptionMs).toBeGreaterThan(0);
        expect(Reflect.get(maintenance, 'processQuiescence')).toBeDefined();
        expect(events.indexOf('quiesce')).toBeLessThan(events.indexOf('backup'));
        expect(events.indexOf('verify-backup-restore')).toBeLessThan(
          events.indexOf('sql-applied'),
        );
        expect(events.indexOf('sql-applied')).toBeLessThan(
          events.lastIndexOf('activate'),
        );
        expect(events.indexOf('exit')).toBeLessThan(events.indexOf(`public:${sha}`));
        expect(migrations).toEqual([{ name: '001_contract' }]);
        expect(rows.map((row) => row.version)).toEqual([2, 2]);
        const activation = attempt.processActivation;
        if (!activation) throw new Error('Activation evidence missing');
        const stop = activation.operations
          .flatMap((operation) => operation.stops ?? [])
          .find((one) => one.name === 'maintenance-web');
        expect(stop).toMatchObject({
          status: 'clean',
          exitCode: 130,
          journalExitCode: 130,
          commandIssued: true,
          observedStopped: true,
          removed: true,
          policy: { source: 'predecessor-adoption' },
        });
        expect(activation.before['maintenance-web']?.pid).toBe(
          oldActivation.after['maintenance-web']?.pid,
        );
        expect(activation.before['maintenance-web']?.status).toBe('online');
        expect(activation.progress?.activationCompleted).toBeTrue();
        const retirementRoot = path.join(
          f.stateRoot,
          'runtime/pm2-stop-policy-adoption-retirements',
        );
        const retirements = await readdir(retirementRoot);
        expect(retirements).toHaveLength(1);
        const retirementFile = retirements[0];
        if (!retirementFile)
          throw new Error('Exact adoption retirement was not published');
        const retirement = Pm2StopPolicyRetirementSchema.parse(
          JSON.parse(await readFile(path.join(retirementRoot, retirementFile), 'utf8')),
        );
        expect(retirement.predecessor.snapshot.pid).toBe(originalWeb.pid);
        expect(retirement.predecessor.stop).toMatchObject({
          status: 'clean',
          exitCode: 130,
          journalExitCode: 130,
          removed: true,
        });
        expect(retirement.successor.snapshot.releaseSha).toBe(sha);
        if (fault === 'lifecycle') {
          const preparations = events.filter((name) =>
            name.startsWith(`prepare:${sha}:`),
          );
          expect(preparations.sort()).toEqual(
            MAINTENANCE_PM2_NAMES.map((name) => `prepare:${sha}:${name}`).sort(),
          );
          for (const name of preparations)
            expect(events.indexOf(name)).toBeLessThan(events.indexOf('quiesce'));
        }
        expect(await realpath(path.join(f.runtimeRoot, 'current'))).toBe(
          path.join(f.runtimeRoot, 'releases', sha),
        );
        expect(
          (
            await (
              await fetch(`http://${f.config.loopback}:${f.config.webPort}/api/identity`)
            ).json()
          ).sha,
        ).toBe(sha);
      } else {
        expect(deployed.exitCode).not.toBe(0);
        expect(await realpath(path.join(f.runtimeRoot, 'current'))).toBe(
          path.join(f.runtimeRoot, 'releases', f.config.oldSha),
        );
        expect(
          attempt.processActivation?.progress?.candidateStart ?? 'not-attempted',
        ).toBe('not-attempted');
        if (fault === 'post-sql' || fault === 'legacy-boundary') {
          expect(events).toContain('sql-applied');
          if (fault === 'post-sql') expect(events).toContain('post-sql-refusal');
          else {
            expect(`${deployed.stdout}\n${deployed.stderr}`).toContain(
              'pm2-stop-policy-generation-unproven',
            );
            expect(attempt.processActivation?.before['maintenance-web']).toMatchObject({
              status: 'stopped',
              pid: 0,
            });
          }
          expect(migrations).toEqual([{ name: '001_contract' }]);
          expect(attempt.processActivation?.progress?.currentSwitch).toBe(
            'not-attempted',
          );
          if (fault === 'post-sql' || fault === 'legacy-boundary') {
            const failedAttemptFile = path.join(f.stateRoot, 'runtime/attempt.json');
            const failedDigest = await fileSha256(failedAttemptFile);
            const metadataFile = path.join(
              f.runtimeRoot,
              'releases',
              sha,
              '.release.json',
            );
            const metadataDigest = await fileSha256(metadataFile);
            for (const name of MAINTENANCE_PM2_NAMES)
              await command(['pm2', 'restart', name]);
            await until(
              async () => {
                try {
                  const response = await fetch(
                    `http://${f.config.loopback}:${f.config.webPort}/api/identity`,
                  );
                  return (
                    response.ok &&
                    z.object({ sha: z.string() }).parse(await response.json()).sha ===
                      f.config.oldSha
                  );
                } catch {
                  return false;
                }
              },
              15000,
              'Restored predecessor Next did not become ready',
            );
            const recovery = await runProcess(
              [
                binary,
                'recover-database-maintenance',
                '--sha',
                sha,
                '--attempt',
                attempt.attemptId,
                '--serving-sha',
                f.config.oldSha,
              ],
              process.cwd(),
              {
                environmentWith: {
                  DEVKIT_FIXTURE_CONFIG: f.configFile,
                  DEVKIT_FIXTURE_BUN: process.execPath,
                },
                timeoutMs: 30000,
              },
            );
            if (recovery.exitCode !== 0)
              throw new Error(
                `post-SQL recovery: ${recovery.stdout}\n${recovery.stderr}`,
              );
            expect(await fileSha256(failedAttemptFile)).toBe(failedDigest);
            expect(await fileSha256(metadataFile)).toBe(metadataDigest);
            expect(await readFile(oldMetadataFile, 'utf8')).toBe(oldMetadata);
            expect(JSON.parse(await readFile(f.config.stateFile, 'utf8'))).toEqual({
              surface: 'inactive',
            });
            expect(
              (await readFile(f.config.eventsFile, 'utf8'))
                .split('\n')
                .filter((entry) => entry === 'sql-applied'),
            ).toHaveLength(1);
          }
        } else {
          expect(events).not.toContain('sql-applied');
          expect(migrations).toEqual([]);
          expect(rows.map((row) => row.version)).toEqual([undefined, undefined]);
          if (
            [
              'wrong-adoption',
              'wrong-generation',
              'pre-stopped',
              'short-timeout',
            ].includes(fault)
          ) {
            /* Refused at admission, before the window: nothing entered, no window left to recover. */
            expect(events).not.toContain('quiesce');
            expect(events).not.toContain('enter');
            expect(
              await Bun.file(
                path.join(f.stateRoot, 'runtime/database-maintenance', `${sha}.json`),
              ).exists(),
            ).toBeFalse();
          }
          /* A row restarted inside `enter` is named before the product's own stop is asked for. */
          if (fault === 'enter-restart') expect(events).not.toContain('quiesce');
          const reasons: Record<string, string> = {
            'wrong-adoption': 'pm2-stop-policy-adoption-mismatch',
            'wrong-generation': 'pm2-stop-policy-adoption-mismatch',
            /* A stopped predecessor with a stop policy is refused by the release's own admission. */
            'pre-stopped': 'pm2-stop-policy-generation-unproven',
            'short-timeout': 'pm2-predecessor-stop-timeout-insufficient',
            'bad-exit': 'Quiescence stop outcome is unproven',
            sigkill: 'Quiescence stop outcome is unproven',
            // The first stopped row's whole-scope census already observes the sibling's late writer.
            'group-remains': 'pm2-predecessor-resources-cgroup-unknown-member',
            'late-detached': 'pm2-predecessor-resources-cgroup-unknown-member',
            'late-browser': 'pm2-predecessor-resources-cgroup-unknown-member',
            'row-drift': 'pm2-maintenance-quiescence',
            'daemon-drift': 'pm2-maintenance-scope-changed',
            'enter-restart': 'pm2-maintenance-predecessor-changed',
          };
          const reason = reasons[fault];
          if (!reason) throw new Error(`Missing negative-control refusal: ${fault}`);
          expect(`${deployed.stdout}\n${deployed.stderr}`).toContain(reason);
          if (
            [
              'bad-exit',
              'sigkill',
              'group-remains',
              'late-detached',
              'late-browser',
            ].includes(fault)
          ) {
            const maintenance = DatabaseMaintenanceEvidenceSchema.parse(
              JSON.parse(
                await readFile(
                  path.join(f.stateRoot, 'runtime/database-maintenance', `${sha}.json`),
                  'utf8',
                ),
              ),
            );
            const failure = maintenance.processQuiescenceFailure;
            expect(failure).toBeDefined();
            const stop = failure?.stops.find(
              (entry) => entry.name === 'maintenance-backend',
            );
            if (fault === 'bad-exit')
              expect(stop).toMatchObject({
                status: 'failed',
                exitCode: 1,
                journalExitCode: 1,
                refusal: 'unclean-exit',
              });
            if (fault === 'sigkill')
              expect(stop).toMatchObject({
                status: 'failed',
                signal: 'SIGKILL',
                refusal: 'unclean-exit',
              });
            if (['group-remains', 'late-detached', 'late-browser'].includes(fault)) {
              expect(failure?.recoveryAllowed).toBeFalse();
              expect(events).not.toContain('recover-before-mutation');
              if (fault === 'late-browser') {
                const originalBackend = oldActivation.after['maintenance-backend'];
                if (!originalBackend) throw new Error('Original browser backend missing');
                await assertFixtureBrowserAlive(f.stateRoot, originalBackend.pid);
              } else {
                await assertFixtureWriterAlive(f.stateRoot);
              }
            }
          }
        }
      }
      if (deployed.exitCode === 0) {
        const apps = z
          .array(
            z.object({
              name: z.string(),
              pm2_env: z.object({ env: z.record(z.string(), z.unknown()).optional() }),
            }),
          )
          .parse(parsePm2Jlist((await command(['pm2', 'jlist'])).stdout))
          .filter((app) => MAINTENANCE_PM2_NAMES.includes(app.name));
        expect(apps.length).toBeGreaterThan(0);
        for (const app of apps)
          expect(app.pm2_env.env?.DEVKIT_CALLER_ONLY).toBeUndefined();
      }
      console.log(
        JSON.stringify({
          maintenancePm2Case: fault,
          exitCode: deployed.exitCode,
          elapsedMs,
          sqlApplied: migrations.length,
          availability: attempt.availability,
          immutableMetadata: true,
        }),
      );
    } catch (cause) {
      let diagnostic: string;
      try {
        diagnostic = await maintenancePm2Diagnostics({
          stateRoot: f.stateRoot,
          listing: (await command(['pm2', 'jlist'])).stdout,
          names: MAINTENANCE_PM2_NAMES,
          fault,
          ports: { backend: f.config.backendPort, web: f.config.webPort },
          ...(Bun.env.PM2_HOME ? { daemonRoot: Bun.env.PM2_HOME } : {}),
        });
      } catch (error) {
        diagnostic = `fixture diagnostics unavailable: ${String(error)}`;
      }
      /*
       * A gate keeps the head and the tail of a failure (2 KiB), so the head names why: the assertion
       * and the engine's own refusal lines, before the long PM2 dump. A daemon-drift failure under
       * release load once left only the dump and a stack, and nothing said what the engine refused with.
       */
      throw new Error(
        `maintenance native failure (${fault}): ${maintenanceFailureHead(cause, answered)}\n${diagnostic}`,
        { cause },
      );
    } finally {
      await stopMaintenanceFixtureChildren(f.stateRoot);
      const listing = await command(['pm2', 'jlist']);
      const registered = z
        .array(z.object({ name: z.string() }))
        .parse(parsePm2Jlist(listing.stdout));
      const names = registered
        .map((row) => row.name)
        .filter((name) => MAINTENANCE_PM2_NAMES.includes(name));
      if (names.length) await command(['pm2', 'delete', ...names]);
      // Each case owns a built Next application, its Git history and release trees.
      // Its processes have stopped, so release its disk space before starting the next case.
      await rm(f.root, { recursive: true, force: true });
    }
  }
  console.log(
    JSON.stringify({
      maintenancePm2: 'verified',
      cases: selectedCases.length,
      realNext: installedNext,
      realSqlite: true,
    }),
  );
}, 285000);
