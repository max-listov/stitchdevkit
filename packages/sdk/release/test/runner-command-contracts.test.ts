import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { assertSealedPlanFits } from '../src/engine/sealed-plan-admission.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { latestAttempt, readRetainedRollback } from '../src/runner/retained-rollback.ts';
import { isReleaseEngineCommand, runReleaseEngineCli } from '../src/runner/runner.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const roots = temporaryRoots();
const SHA = 'a'.repeat(40);
const PREVIOUS_SHA = 'b'.repeat(40);
const HASH = '0'.repeat(64);
const NOW = '2026-12-27T00:00:00.000Z';

function sealedMetadata(preparedPlanDigest: string) {
  return {
    sha: SHA,
    subject: 'fixture release',
    runtime: { name: 'bun', version: '1.4.5', lockfileSha256: HASH },
    preparedAt: NOW,
    previousSha: null,
    activatedAt: null,
    logOffsets: null,
    preflightProbes: {},
    gateEvidence: { mode: 'executed', reason: 'fixture', gates: [] },
    preparedPlanDigest,
    prepareCommands: { count: 0, totalDurationMs: 0, totalWaitMs: 0 },
  };
}

describe('sealed plan admission', () => {
  test('allows absent metadata or matching plan digests and refuses a different plan', async () => {
    const root = await roots('sealed-plan-');
    const plan = ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'full',
      reason: 'fixture full release',
      changedPaths: ['package.json'],
      adoptionPaths: [],
      controlPlanePaths: [],
      components: ['app'],
      gates: [],
      builds: [],
      outputs: [],
      reusedOutputs: [],
      processes: [],
      processOutputs: {},
      probes: [],
      databaseImpact: false,
    });
    const planFile = path.join(root, 'plan.json');
    await writeFile(planFile, JSON.stringify(plan));

    await assertSealedPlanFits({ runtimeRoot: root, sha: SHA, planFile });

    const releaseDir = path.join(root, 'releases', SHA);
    await mkdir(releaseDir, { recursive: true });
    await writeFile(
      path.join(releaseDir, '.release.json'),
      JSON.stringify(sealedMetadata(canonicalDigest(plan))),
    );
    await assertSealedPlanFits({ runtimeRoot: root, sha: SHA, planFile });

    await writeFile(
      path.join(releaseDir, '.release.json'),
      JSON.stringify(sealedMetadata('f'.repeat(64))),
    );
    await expect(
      assertSealedPlanFits({ runtimeRoot: root, sha: SHA, planFile }),
    ).rejects.toThrow('a sealed source cannot resume a different plan');

    const badPlan = path.join(root, 'bad-plan.json');
    await writeFile(badPlan, '{}');
    await assertSealedPlanFits({ runtimeRoot: root, sha: SHA, planFile: badPlan });
  });
});

describe('retained rollback reading', () => {
  test('returns null when no attempt is present or rollback failed before writing one, and refuses uncorrelated attempts', async () => {
    const runtimeRoot = await roots('retained-rollback-');
    const project = boundReleaseProject({
      ...portableProject,
      runtimeRoot,
    });
    const layout = createReleaseLayout(
      ReleaseOptionsSchema.parse({
        command: 'rollback',
        sha: SHA,
        expectedCurrent: PREVIOUS_SHA,
        project,
      }),
    );

    expect(await latestAttempt(layout)).toBeNull();
    await mkdir(path.dirname(layout.attemptReportPath), { recursive: true });
    await writeFile(layout.attemptReportPath, 'not-json');
    expect(await latestAttempt(layout)).toBeNull();

    const stage = {
      request: {
        schemaVersion: 1 as const,
        sha: SHA,
        previousSha: PREVIOUS_SHA,
        invocationId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        reason: 'manual rollback test',
        actor: { kind: 'human' as const, name: 'Operator' },
        expectedIdentity: null,
        processMode: 'systemd' as const,
      },
      previousAttemptId: null,
      startedAt: NOW,
    };

    expect(await readRetainedRollback(layout, stage, 1)).toBeNull();
    await expect(readRetainedRollback(layout, stage, 0)).rejects.toThrow(
      'rollback-activation-evidence-mismatch',
    );
  });
});

describe('runner command dispatch contracts', () => {
  test('validates arguments for operator, verification and manual-rollback commands', async () => {
    const root = await roots('runner-dispatch-');
    const project = boundReleaseProject(portableProject);

    expect(isReleaseEngineCommand('discard-candidate')).toBe(true);
    expect(isReleaseEngineCommand('verify')).toBe(true);
    expect(isReleaseEngineCommand('manual-rollback')).toBe(true);
    expect(isReleaseEngineCommand('not-an-engine-command')).toBe(false);

    await expect(
      runReleaseEngineCli(project, root, ['discard-candidate']),
    ).rejects.toThrow('Usage: discard-candidate --sha <40-hex SHA>');

    await expect(
      runReleaseEngineCli(project, root, ['recover-unsettled-activation', '--unknown']),
    ).rejects.toThrow('Usage: recover-unsettled-activation [--sha <40-hex SHA>]');

    await expect(
      runReleaseEngineCli(project, root, ['verify', '--plan']),
    ).rejects.toThrow('verify --plan requires a JSON value');

    await expect(
      runReleaseEngineCli(project, root, ['verify', '--invocation-id']),
    ).rejects.toThrow('verify --invocation-id requires a value');

    await expect(
      runReleaseEngineCli(project, root, ['manual-rollback', '{}']),
    ).rejects.toBeInstanceOf(z.ZodError);
  });
});
