import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

for (const manual of [false, true]) {
  for (const activationFails of [false, true]) {
    test(`first failure honors predecessor recovery (manual=${manual}, activation=${activationFails})`, async () => {
      const fixture = await createReleaseFixture();
      let restored = 0;
      const project = boundReleaseProject({
        ...fixture.project,
        database: undefined,
        processSupervisor: {
          ...fixture.project.processSupervisor,
          async activate(context, input) {
            if (activationFails) throw new Error('candidate unhealthy');
            return fixture.project.processSupervisor.activate(context, input);
          },
          async recoverInitial() {
            restored++;
            return true;
          },
        },
        probes: [
          {
            id: 'candidate-health',
            phase: 'post-activation',
            async verify() {
              throw new Error('candidate unhealthy');
            },
          },
        ],
        recovery: {
          verificationFailure: {
            withoutDatabaseChanges: manual ? 'manual' : 'rollback',
            withDatabaseChanges: 'manual',
          },
        },
      });
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        project,
        processMode: 'supervisor',
        plan: {
          ...fixtureReleasePlan,
          databaseImpact: false,
          probes: ['candidate-health'],
        },
      });
      await expect(runRelease(options)).rejects.toThrow('candidate unhealthy');
      const layout = createReleaseLayout(options);
      const report = ReleaseAttemptSchema.parse(
        JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
      );
      // A generic supervisor error does not prove whether the candidate was started.
      const manualRequired = manual || activationFails;
      expect(report.recovery).toBe(manualRequired ? 'manual-required' : 'rolled-back');
      expect(restored).toBe(manualRequired ? 0 : 1);
      if (activationFails) {
        expect(report.processActivation?.progress?.candidateStart).toBe('unknown');
        expect(report.processActivation?.progress?.activationCompleted).toBeFalse();
      }
      expect(await getActiveReleaseSha(layout)).toBe(
        manual && !activationFails ? fixture.sha : null,
      );
      if (!manualRequired)
        expect((await readReleaseMetadata(layout)).processActivationIntent).toBeNull();
    }, 30_000);
  }
}
