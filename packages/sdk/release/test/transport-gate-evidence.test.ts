import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { gateToolIdentity } from 'stitchdevkit';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import type { TransportGateEvidence } from '../src/engine/schema-core.ts';
import {
  executeEveryReleaseGate,
  executeReleaseGates,
  runEveryReleaseGate,
} from '../src/plan/gate-execution.ts';
import {
  type DirectSourceGateRun,
  directGateDeclarationDigest,
  exactSourceDigest,
  sealDirectGateEvidence,
} from '../src/transports/direct-gate-evidence.ts';
import {
  readTransportGateEvidence,
  writeTransportGateEvidence,
} from '../src/transports/gate-evidence.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  createReleaseFixture,
  fixtureReleasePlan,
  type ReleaseFixture,
} from './project-fixture.ts';

const HOSTED_ENVIRONMENT = {
  GITHUB_RUN_ID: '424242',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_REPOSITORY: 'example/consumer',
  GITHUB_WORKFLOW_REF: 'example/consumer/.github/workflows/deploy.yml@refs/heads/main',
};

function evidenceFor(
  fixture: ReleaseFixture,
  overrides: Partial<Extract<TransportGateEvidence, { schemaVersion: 2 }>> = {},
): Extract<TransportGateEvidence, { schemaVersion: 2 }> {
  return {
    schemaVersion: 2,
    sha: fixture.sha,
    gates: ['fixture-gate'],
    timing: {
      id: 'source-gates',
      startedAt: '2026-08-14T00:00:00.000Z',
      finishedAt: '2026-08-14T00:00:01.000Z',
      durationMs: 1_000,
    },
    provenance: {
      kind: 'github-actions',
      runId: '424242',
      runAttempt: '1',
      repository: 'example/consumer',
      workflowRef: HOSTED_ENVIRONMENT.GITHUB_WORKFLOW_REF,
    },
    ...overrides,
  };
}

/** A gate command that proves execution by writing a marker into the fixture root. */
function markerGateProject(fixture: ReleaseFixture, markerPath: string) {
  return boundReleaseProject({
    ...fixture.project,
    componentCommands: {
      ...fixture.project.componentCommands,
      gates: {
        'fixture-gate': {
          executable: 'bun',
          args: ['-e', `await Bun.write(${JSON.stringify(markerPath)}, 'ran')`],
          phase: 'validate',
          dependsOn: [],
        },
      },
      builds: fixture.project.componentCommands?.builds ?? {},
    },
  });
}

describe('transport gate evidence', () => {
  test('direct evidence binds source bytes, runner and declared gate plan', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject({
      ...fixture.project,
      componentCommands: {
        ...fixture.project.componentCommands,
        gates: {
          'fixture-gate': {
            executable: 'bun',
            args: ['-e', ''],
            phase: 'validate',
            dependsOn: [],
            execution: 'source',
          },
        },
        builds: fixture.project.componentCommands?.builds ?? {},
      },
    });
    const invocationId = randomUUID();
    const runnerSha256 = '0'.repeat(64);
    const run: DirectSourceGateRun = {
      execution: await executeReleaseGates({
        project,
        projectRoot: fixture.publisherRoot,
        plan: fixtureReleasePlan,
        executing: 'source',
      }),
      gates: ['fixture-gate'],
      timing: {
        id: 'source-gates',
        startedAt: '2026-08-26T00:00:00.000Z',
        finishedAt: '2026-08-26T00:00:01.000Z',
        durationMs: 1_000,
      },
      sourceDigest: await exactSourceDigest({
        repositoryRoot: fixture.repositoryRoot,
        sha: fixture.sha,
      }),
      toolIdentity: gateToolIdentity(),
    };
    const evidence = sealDirectGateEvidence({
      run,
      project,
      plan: fixtureReleasePlan,
      sha: fixture.sha,
      invocationId,
      runnerSha256,
    });
    const baseOptions = {
      ...fixture.options,
      project,
      invocationId,
      transportRunId: `direct-${invocationId}`,
      runnerSha256,
    };

    const wrongRunner = sealDirectGateEvidence({
      run,
      project,
      plan: fixtureReleasePlan,
      sha: fixture.sha,
      invocationId,
      runnerSha256: '1'.repeat(64),
    });
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({ ...baseOptions, gateEvidence: wrongRunner }),
      ),
    ).rejects.toThrow('runner identity mismatch');

    const changedProject = boundReleaseProject({
      ...project,
      componentCommands: {
        ...project.componentCommands,
        gates: {
          'fixture-gate': {
            ...project.componentCommands?.gates?.['fixture-gate'],
            executable: 'bun',
            args: ['-e', "console.log('changed gate')"],
            phase: 'validate',
            dependsOn: [],
            execution: 'source',
          },
        },
        builds: project.componentCommands?.builds ?? {},
      },
    });
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...baseOptions,
          project: changedProject,
          gateEvidence: evidence,
        }),
      ),
    ).rejects.toThrow('declaration or toolchain mismatch');

    await runRelease(
      ReleaseOptionsSchema.parse({ ...baseOptions, gateEvidence: evidence }),
    );
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(
        await readFile(
          createReleaseLayout(ReleaseOptionsSchema.parse(baseOptions)).attemptReportPath,
          'utf8',
        ),
      ),
    );
    expect(attempt.gateEvidence).toMatchObject({
      mode: 'split-executed',
      sourceGates: ['fixture-gate'],
      targetGates: [],
    });
  }, 180_000);

  test('accepted evidence skips candidate gates and lands in the receipt', async () => {
    const fixture = await createReleaseFixture();
    const markerPath = path.join(fixture.root, 'gate-ran');
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      /*
       * Portable, because that is the case hosted evidence can cover: the bytes
       * that serve are the bytes that were checked, and their identity says so.
       */
      project: {
        ...markerGateProject(fixture, markerPath),
        buildMode: 'portable-artifact',
      },
      transportRunId: '424242',
      gateEvidence: evidenceFor(fixture),
    });

    await runRelease(options);

    expect(await Bun.file(markerPath).exists()).toBeFalse();
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(createReleaseLayout(options).attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('verified');
    expect(attempt.gateEvidence).toEqual({
      mode: 'transport-executed',
      reason: 'gates executed by the transport run on an exact-SHA hosted checkout',
      gates: ['fixture-gate'],
      provenance: {
        kind: 'github-actions',
        runId: '424242',
        runAttempt: '1',
        repository: 'example/consumer',
        workflowRef: HOSTED_ENVIRONMENT.GITHUB_WORKFLOW_REF,
      },
    });
  });

  /**
   * A build that happens here is proven here.
   *
   * Hosted evidence covers a checkout of the same revision on another machine.
   * A `build-in-place` build is defined by depending on this one — its data, its
   * adapters, its database — so the artifact the hosted runner proved is not the
   * artifact this node will activate, and accepting that evidence files proof of
   * one build against another. The witness is kept; the gates run here anyway.
   */
  test('a build-in-place candidate is gated on this node, not by the hosted run', async () => {
    const fixture = await createReleaseFixture();
    const markerPath = path.join(fixture.root, 'gate-ran');
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: markerGateProject(fixture, markerPath),
      transportRunId: '424242',
      gateEvidence: evidenceFor(fixture),
    });
    expect(options.project.buildMode).toBe('build-in-place');

    await runRelease(options);

    /* The gate ran on the candidate this node built and is about to serve. */
    expect(await Bun.file(markerPath).exists()).toBeTrue();
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(createReleaseLayout(options).attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('verified');
    expect(attempt.gateEvidence).toMatchObject({
      mode: 'executed',
      gates: ['fixture-gate'],
      /* Nothing is lost: the hosted run is recorded as a witness, not as authority. */
      witness: { kind: 'github-actions', runId: '424242' },
    });
  }, 180_000);

  test('evidence for another commit, another run or missing gates fails closed', async () => {
    const fixture = await createReleaseFixture();
    const markerPath = path.join(fixture.root, 'gate-ran');
    const project = markerGateProject(fixture, markerPath);
    const attempts: Array<{
      evidence: TransportGateEvidence;
      transportRunId: string;
      message: string;
    }> = [
      {
        evidence: evidenceFor(fixture, { sha: 'f'.repeat(40) }),
        transportRunId: '424242',
        message: 'Transport gate evidence is for',
      },
      {
        evidence: evidenceFor(fixture),
        transportRunId: 'direct-run',
        message: 'belongs to run 424242',
      },
      {
        evidence: evidenceFor(fixture, { gates: ['some-other-gate'] }),
        transportRunId: '424242',
        message: 'missing gates: fixture-gate',
      },
    ];
    for (const attempt of attempts) {
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        project,
        transportRunId: attempt.transportRunId,
        gateEvidence: attempt.evidence,
      });
      await expect(runRelease(options)).rejects.toThrow(attempt.message);
      expect(await Bun.file(markerPath).exists()).toBeFalse();
    }
  });

  test('the full project gate sentinel covers any component plan', async () => {
    const fixture = await createReleaseFixture();
    const markerPath = path.join(fixture.root, 'gate-ran');
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: {
        ...markerGateProject(fixture, markerPath),
        buildMode: 'portable-artifact',
      },
      transportRunId: '424242',
      gateEvidence: evidenceFor(fixture, { gates: ['project-gate'] }),
    });

    await runRelease(options);
    expect(await Bun.file(markerPath).exists()).toBeFalse();
  });

  test('a planless sweep runs component gates, never the application-building monolith', async () => {
    const fixture = await createReleaseFixture();
    const componentMarker = path.join(fixture.root, 'component-gate-ran');
    const hostMarker = path.join(fixture.root, 'host-gate-ran');
    const monolithMarker = path.join(fixture.root, 'monolith-gate-ran');
    const project = boundReleaseProject({
      ...fixture.project,
      commands: {
        ...fixture.project.commands,
        gates: {
          executable: 'bun',
          args: ['-e', `await Bun.write(${JSON.stringify(monolithMarker)}, 'ran')`],
        },
      },
      componentCommands: {
        ...fixture.project.componentCommands,
        gates: {
          'fixture-gate': {
            executable: 'bun',
            args: ['-e', `await Bun.write(${JSON.stringify(componentMarker)}, 'ran')`],
            phase: 'validate',
            dependsOn: [],
          },
          'host-preflight': {
            executable: 'bun',
            args: ['-e', `await Bun.write(${JSON.stringify(hostMarker)}, 'ran')`],
            phase: 'validate',
            dependsOn: [],
          },
        },
        builds: fixture.project.componentCommands?.builds ?? {},
      },
    });

    const executed = await runEveryReleaseGate({
      project,
      projectRoot: fixture.publisherRoot,
      excludedGates: ['host-preflight'],
    });

    expect(executed).toEqual(['fixture-gate']);
    expect(await Bun.file(componentMarker).exists()).toBeTrue();
    expect(await Bun.file(hostMarker).exists()).toBeFalse();
    expect(await Bun.file(monolithMarker).exists()).toBeFalse();
  });

  test('evidence can only be produced on a hosted runner and names its checkout', async () => {
    const fixture = await createReleaseFixture();
    const outputPath = path.join(fixture.root, 'gate-evidence.json');
    const project = boundReleaseProject({
      ...fixture.project,
      componentCommands: {
        ...fixture.project.componentCommands,
        gates: {
          'fixture-gate': {
            executable: 'bun',
            args: ['-e', 'console.log(1)'],
            phase: 'validate',
            dependsOn: [],
            execution: 'source',
          },
        },
        builds: fixture.project.componentCommands?.builds ?? {},
      },
    });

    await expect(
      writeTransportGateEvidence({
        projectRoot: fixture.publisherRoot,
        outputPath,
        project,
        execution: await executeEveryReleaseGate({
          project,
          projectRoot: fixture.publisherRoot,
          executing: 'source',
        }),
        runner: {
          project,
          projectRoot: fixture.publisherRoot,
          runnerEntrypoint: import.meta.path,
        },
        startedAt: new Date(),
        environment: {},
      }),
    ).rejects.toThrow('requires a hosted runner');

    const written = await writeTransportGateEvidence({
      projectRoot: fixture.publisherRoot,
      outputPath,
      project,
      execution: await executeEveryReleaseGate({
        project,
        projectRoot: fixture.publisherRoot,
        executing: 'source',
      }),
      runner: {
        project,
        projectRoot: fixture.publisherRoot,
        runnerEntrypoint: import.meta.path,
      },
      startedAt: new Date(),
      environment: HOSTED_ENVIRONMENT,
    });
    const digestInput = {
      project,
      sourceDigest: 'a'.repeat(64),
      runnerSha256: 'b'.repeat(64),
      toolIdentity: gateToolIdentity(),
    };
    const sourceGate = project.componentCommands?.gates['fixture-gate'];
    if (!sourceGate) throw new Error('Expected source gate fixture');
    const changedLimits = boundReleaseProject({
      ...project,
      componentCommands: {
        ...project.componentCommands,
        builds: project.componentCommands?.builds ?? {},
        gates: {
          ...project.componentCommands?.gates,
          'fixture-gate': {
            ...sourceGate,
            buildResourceLimits: { memoryMb: 2048 },
          },
        },
      },
    });
    expect(directGateDeclarationDigest(digestInput)).not.toBe(
      directGateDeclarationDigest({ ...digestInput, project: changedLimits }),
    );
    expect(written.sha).toBe(fixture.sha);
    expect(await readTransportGateEvidence(outputPath)).toEqual(written);
  });
});
