import { expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import type { ReleaseProcessSupervisor } from '../src/contract/adapters.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { candidateGateStateRoot } from '../src/engine/release-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { createReleaseFixture } from './project-fixture.ts';

/** Whether a path is there; a missing one is the answer, not a failure. */
const exists = (file: string) =>
  stat(file).then(
    () => true,
    // tolerates: a path that is not there is what the assertion asks about.
    () => false,
  );

/**
 * A release of the fixture project, with a supervisor that can be told to refuse the health
 * check of the next release, and the options of the release after it.
 */
async function releasedFixture() {
  const f = await createReleaseFixture();
  const original = f.project.processSupervisor;
  const state = { refuseHealth: false };
  const supervisor: ReleaseProcessSupervisor = {
    ...original,
    async assertHealthy(context, input) {
      if (state.refuseHealth) throw new Error('controlled: verification refused');
      return original.assertHealthy(context, input);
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
  return {
    initial,
    state,
    /** The options of a release of one more commit, pushed to the fixture's origin. */
    async next() {
      const source = 'packages/backend/src/index.ts';
      await mkdir(path.dirname(path.join(f.publisherRoot, source)), { recursive: true });
      await writeFile(path.join(f.publisherRoot, source), 'export const next = true;\n');
      await git(f.publisherRoot, 'add', source);
      await git(f.publisherRoot, 'commit', '-m', 'next candidate');
      await git(f.publisherRoot, 'push', 'origin', 'main');
      const sha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
      if (!initial.plan) throw new Error('Missing fixture plan');
      return ReleaseOptionsSchema.parse({
        ...initial,
        command: 'auto',
        sha,
        plan: { ...initial.plan, databaseImpact: false },
      });
    },
  };
}

test('a verified release names the steps of candidate, migrate and verify, and keeps no gate state of its candidate', async () => {
  const fixture = await releasedFixture();
  await runRelease(fixture.initial);
  const options = await fixture.next();
  await runRelease(options);
  const attempt = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(createReleaseLayout(options).attemptReportPath, 'utf8')),
  );
  const named = (stage: string) =>
    attempt.stages
      .filter((timing) => timing.id === stage)
      .flatMap((timing) => timing.operations.map((operation) => operation.id));
  /* The line `verify-time unnamed=…` read these as nobody's: each is now a step of its stage. */
  expect(named('verify')).toEqual(
    expect.arrayContaining([
      'database',
      'output-integrity',
      'process-stability',
      'probes',
      'logs',
    ]),
  );
  expect(named('candidate')).toEqual(expect.arrayContaining(['seal', 'seal-validation']));
  expect(named('migrate')).toEqual(
    expect.arrayContaining(['transition-plan', 'migration']),
  );
  expect(named('activate')).toEqual(expect.arrayContaining(['activation-checkpoint']));
  /* The first runtime stage admits the run, and that time is its step, not its remainder. */
  expect(
    attempt.stages.flatMap((timing) => timing.operations.map((one) => one.id)),
  ).toContain('runtime-admission');
  /* The gates of the candidate ran under its root, and a verified release leaves none behind. */
  expect(await exists(candidateGateStateRoot(options))).toBe(false);
  expect(await exists(path.dirname(candidateGateStateRoot(options)))).toBe(false);
});

test('a release that fails after its gates keeps the state they kept, and says where', async () => {
  const fixture = await releasedFixture();
  await runRelease(fixture.initial);
  const options = await fixture.next();
  fixture.state.refuseHealth = true;
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    await expect(runRelease(options)).rejects.toThrow('controlled: verification refused');
  } finally {
    console.log = log;
  }
  const root = candidateGateStateRoot(options);
  expect(await exists(root)).toBe(true);
  expect(lines.join('\n')).toContain(
    `→ the gates of this candidate kept their state at ${root}`,
  );
});
