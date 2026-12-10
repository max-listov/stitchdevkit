import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import type { ReleaseProcessSupervisor } from '../src/contract/adapters.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';
import type { ProcessActivationProgress } from '../src/process/process-activation-stop.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { createReleaseFixture } from './project-fixture.ts';

const RETIRED_STEP = 'Removed the registration of fixture-api';

/**
 * Where the second release of the fixture fails, and whether the engine may then ask the
 * supervisor to remove the release's stopped candidates. Only an activation that attempted a
 * candidate start and did not complete qualifies: before a start there is no candidate of this
 * release, and after a completed activation its candidates have served.
 */
interface ReleaseFailure {
  at: 'candidate-start' | 'before-start' | 'verification';
  where: string;
  retires: boolean;
}

const FAILURES: readonly ReleaseFailure[] = [
  {
    at: 'candidate-start',
    where: 'an activation that started a candidate and did not complete',
    retires: true,
  },
  {
    at: 'before-start',
    where: 'an activation that refused before any start',
    retires: false,
  },
  {
    at: 'verification',
    where: 'a verification after a completed activation',
    retires: false,
  },
];

for (const failure of FAILURES)
  test(`${failure.where} ${failure.retires ? 'removes' : 'keeps'} the release's stopped candidates`, async () => {
    const f = await createReleaseFixture();
    const original = f.project.processSupervisor;
    const asked: { sha: string; releaseRoot: string; processes: string[] }[] = [];
    let failing = false;
    const refused = (
      input: Parameters<ReleaseProcessSupervisor['activate']>[1],
      candidateStart: ProcessActivationProgress['candidateStart'],
    ) =>
      new ProcessActivationFailure(`controlled: ${failure.where}`, {
        actions: input.actions,
        after: input.before,
        observation: 'complete',
        operations: [{ id: 'inspect', durationMs: 1 }],
        progress: {
          predecessorStop: 'not-attempted',
          candidateStart,
          currentSwitch: 'not-attempted',
          activationCompleted: false,
        },
      });
    const supervisor: ReleaseProcessSupervisor = {
      ...original,
      async activate(context, input) {
        if (failing && failure.at === 'candidate-start')
          throw refused(input, 'attempted');
        if (failing && failure.at === 'before-start')
          throw refused(input, 'not-attempted');
        return original.activate(context, input);
      },
      async assertHealthy(context, input) {
        if (failing && failure.at === 'verification')
          throw new Error(`controlled: ${failure.where}`);
        return original.assertHealthy(context, input);
      },
      async retireStoppedCandidates(context, input) {
        asked.push({
          sha: context.sha,
          releaseRoot: context.releaseRoot,
          processes: [...input.processes],
        });
        return ['fixture-api'];
      },
    };
    const project = boundReleaseProject({
      ...f.project,
      processSupervisor: supervisor,
      processActivation: { targetBindingStrategy: 'disruptive' },
      recovery: {
        verificationFailure: {
          withoutDatabaseChanges: 'manual',
          withDatabaseChanges: 'manual',
        },
      },
    });
    const initial = ReleaseOptionsSchema.parse({
      ...f.options,
      project,
      processMode: 'supervisor',
    });
    await runRelease(initial);
    expect(asked).toEqual([]);
    const source = 'packages/backend/src/index.ts';
    await mkdir(path.dirname(path.join(f.publisherRoot, source)), { recursive: true });
    await writeFile(path.join(f.publisherRoot, source), 'export const next = true;\n');
    await git(f.publisherRoot, 'add', source);
    await git(f.publisherRoot, 'commit', '-m', 'next candidate');
    await git(f.publisherRoot, 'push', 'origin', 'main');
    const sha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
    if (!initial.plan) throw new Error('Missing fixture plan');
    const options = ReleaseOptionsSchema.parse({
      ...initial,
      command: 'auto',
      sha,
      plan: { ...initial.plan, databaseImpact: false },
    });
    failing = true;
    await expect(runRelease(options)).rejects.toThrow(`controlled: ${failure.where}`);
    const layout = createReleaseLayout(options);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.stage).toBe(failure.at === 'verification' ? 'verify' : 'activate');
    const steps = attempt.recoverySteps.join('\n');
    if (failure.retires) {
      expect(asked).toEqual([
        { sha, releaseRoot: layout.releaseRoot, processes: ['fixture-api'] },
      ]);
      expect(steps).toContain(RETIRED_STEP);
    } else {
      expect(asked).toEqual([]);
      expect(steps).not.toContain(RETIRED_STEP);
    }
  });
