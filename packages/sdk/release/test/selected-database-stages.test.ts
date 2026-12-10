import { expect, test } from 'bun:test';
import path from 'node:path';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const commands: ('auto' | 'bootstrap')[] = ['auto', 'bootstrap'];
const orderings: ('build-before-migrate' | 'migrate-before-build')[] = [
  'build-before-migrate',
  'migrate-before-build',
];

for (const command of commands)
  for (const ordering of orderings)
    for (const impact of [false, true])
      test(command +
        ' ' +
        ordering +
        ' DB impact=' +
        impact +
        ' keeps announced and executed stages equal', async () => {
        const fixture = await createReleaseFixture();
        if (!fixture.project.database || !fixture.project.componentCommands)
          throw new Error('missing fixture contracts');
        let inspected = 0;
        let seedInspected = 0;
        let selectedProbe = 0;
        let unselectedProbe = 0;
        const project = boundReleaseProject({
          ...fixture.project,
          database: {
            ...fixture.project.database,
            ordering,
            migrate: {
              executable: 'bun',
              args: [
                '-e',
                "const file=process.env.DEVKIT_RELEASE_STATE_ROOT+'/runtime/migrate-count'; const count=await Bun.file(file).exists()?Number(await Bun.file(file).text()):0; await Bun.write(file,String(count+1));",
              ],
            },
            adapter: {
              ...fixture.project.database.adapter,
              inspect: async () => {
                inspected++;
                return impact
                  ? { ready: true, pending: [], details: 'ready' }
                  : { ready: false, pending: ['deferred-backend'], details: 'pending' };
              },
            },
            inspectSeed: async () => {
              seedInspected++;
              return 'absent';
            },
          },
          componentCommands: {
            ...fixture.project.componentCommands,
            gates: {
              'fixture-gate': {
                executable: 'bun',
                args: ['-e', "console.log('database-gate')"],
                phase: 'validate',
                dependsOn: [],
                reads: ['database'],
              },
            },
          },
          probes: [
            {
              id: 'selected-probe',
              phase: 'post-activation',
              verify: async () => {
                selectedProbe++;
              },
            },
            {
              id: 'unselected-probe',
              phase: 'post-activation',
              verify: async () => {
                unselectedProbe++;
              },
            },
          ],
        });
        const options = ReleaseOptionsSchema.parse({
          ...fixture.options,
          command,
          project,
          processMode: 'supervisor',
          plan: {
            ...fixture.options.plan,
            databaseImpact: impact,
            probes: ['selected-probe'],
          },
        });
        await runRelease(options);
        const layout = createReleaseLayout(options);
        const attempt = ReleaseAttemptSchema.parse(
          await Bun.file(layout.attemptReportPath).json(),
        );
        const completed = attempt.stages.map((stage) => stage.id);
        expect(attempt.status).toBe('verified');
        expect(completed).toEqual(attempt.plannedStages ?? []);
        expect(completed.includes('seed')).toBe(impact);
        expect(completed).toContain('database-gates');
        expect(selectedProbe).toBeGreaterThan(0);
        expect(unselectedProbe).toBe(0);
        if (impact) {
          expect(inspected).toBeGreaterThan(0);
          expect(seedInspected).toBeGreaterThan(0);
          expect(
            await Bun.file(path.join(layout.stateRoot, 'runtime', 'seed-count')).text(),
          ).toBe('1');
          expect(
            await Bun.file(
              path.join(layout.stateRoot, 'runtime', 'migrate-count'),
            ).text(),
          ).toBe('1');
        } else {
          expect(inspected).toBe(0);
          const standalone = await verifyRelease(
            ReleaseOptionsSchema.parse({
              ...options,
              command: 'verify',
              plan: undefined,
            }),
            {},
            { logWindow: 'verification' },
          );
          expect(inspected).toBe(0);
          expect(standalone.capabilities[project.database?.adapter.id ?? '']).toBe(
            'not-checked',
          );
          expect(
            await Bun.file(
              path.join(layout.stateRoot, 'runtime', 'migrate-count'),
            ).exists(),
          ).toBe(false);
          expect(seedInspected).toBe(0);
          expect(
            await Bun.file(path.join(layout.stateRoot, 'runtime', 'seed-count')).exists(),
          ).toBe(false);
        }
      }, 60_000);
