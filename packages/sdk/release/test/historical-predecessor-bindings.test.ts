import { describe, expect, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { canonicalDigestPure } from '../../src/canonical-digest-pure.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type {
  SystemdSupervisorDriver,
  SystemdUnitObservation,
} from '../src/adapters/systemd-host-driver.ts';
import { ReleaseProcessSchema } from '../src/contract/release-process.ts';
import {
  ReleaseMetadataSchema,
  ReleaseRetentionMetadataSchema,
  ReleaseVerificationSchema,
} from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  readReleaseMetadata,
  readReleaseRetentionMetadata,
} from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { readPreviousBuildAssetsManifest } from '../src/engine/output-tree-digest.ts';
import { runRelease } from '../src/engine/release.ts';
import { NodeReleaseObservationPageSchema } from '../src/node/observation/release-contract.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import {
  ProcessActivationEvidenceSchema,
  ProcessActivationIntentSchema,
} from '../src/process/process-activation.ts';
import { createActivationSetIdentity } from '../src/process/process-binding.ts';
import { generationEnvironment } from '../src/runtime/generation.ts';
import {
  HistoricalRuntimeGenerationSchema,
  type RuntimeGeneration,
  RuntimeGenerationSchema,
} from '../src/runtime/generation-contract.ts';
import { readRuntimeGeneration } from '../src/runtime/generation-read.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const ASSETS = 'site/_assets';
const CHUNK_LINE =
  "await Bun.write('site/_assets/chunk-' + (await Bun.file('chunk-name.txt').text()).trim() + '.js', 'chunk of ' + (await Bun.file('chunk-name.txt').text()).trim());";
const PREDECESSOR_SHA = '1'.repeat(40);
const SERVING_SHA = '2'.repeat(40);
const DIGEST = 'a'.repeat(64);
const NOW = '2026-12-13T18:54:00.000Z';

function sealGeneration(input: {
  sha: string;
  releaseRoot: string;
  stateRoot: string;
  processExtras?: Record<string, unknown>;
  bootExtras?: Record<string, unknown>;
}) {
  const content = {
    schema: 'runtime-generation/v1',
    sha: input.sha,
    declarationDigest: DIGEST,
    releaseRoot: input.releaseRoot,
    stateRoot: input.stateRoot,
    process: {
      name: 'fixture-api',
      cwd: '.',
      executable: 'build-output/app.txt',
      interpreter: '/usr/local/bin/bun',
      outputs: ['build-output', 'site'],
      runtimeStatePaths: [],
      stateRootEnv: ['RUNTIME_DATA_ROOT'],
      statePathsEnv: {},
      portEnv: ['PORT'],
      stopTimeoutMs: 10_000,
      logs: {
        out: 'logs/out.log',
        error: 'logs/error.log',
        combined: 'logs/combined.log',
      },
      ...(input.processExtras ?? {}),
    },
    databaseNames: [],
    managedIdentity: true,
    boot: {
      executable: path.posix.join(input.releaseRoot, 'build-output/app.txt'),
      interpreter: '/usr/local/bin/bun',
      args: [],
      cwd: input.releaseRoot,
      ...(input.bootExtras ?? {}),
    },
  };
  return {
    ...content,
    digest: canonicalDigestPure(content),
  };
}

function sampleServingActivation(input: {
  servingReleaseRoot: string;
  predecessorReleaseRoot: string;
  stateRoot: string;
  predecessorProcessExtras: Record<string, unknown>;
  predecessorBootExtras?: Record<string, unknown>;
}) {
  const servingGen = RuntimeGenerationSchema.parse(
    sealGeneration({
      sha: SERVING_SHA,
      releaseRoot: input.servingReleaseRoot,
      stateRoot: input.stateRoot,
    }),
  );
  const predecessorGen = sealGeneration({
    sha: PREDECESSOR_SHA,
    releaseRoot: input.predecessorReleaseRoot,
    stateRoot: input.stateRoot,
    processExtras: input.predecessorProcessExtras,
    bootExtras: input.predecessorBootExtras,
  });
  const servingBinding = {
    sha: SERVING_SHA,
    releaseRoot: input.servingReleaseRoot,
    outputs: { 'build-output': DIGEST, site: DIGEST },
    runtimeGeneration: servingGen,
  };
  const predecessorBinding = {
    sha: PREDECESSOR_SHA,
    releaseRoot: input.predecessorReleaseRoot,
    outputs: { 'build-output': DIGEST, site: DIGEST },
    runtimeGeneration: predecessorGen,
  };
  const activationSet = createActivationSetIdentity({
    logicalReleaseSha: SERVING_SHA,
    bindings: { 'fixture-api': servingBinding },
  });
  return {
    servingGen,
    predecessorGen,
    servingBinding,
    predecessorBinding,
    activation: {
      schemaVersion: 2,
      planDigest: DIGEST,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['fixture-api'],
      actions: { 'fixture-api': 'reconcile' },
      decisions: {
        'fixture-api': {
          action: 'reconcile',
          reason: 'target-binding-change',
        },
      },
      bindings: { 'fixture-api': servingBinding },
      activationSet,
      before: {},
      after: {
        'fixture-api': {
          pid: 1234,
          restartCount: 0,
          startedAt: 1_700_000_000_000,
          status: 'online',
          cwd: input.servingReleaseRoot,
          executable: path.posix.join(input.servingReleaseRoot, 'build-output/app.txt'),
          releaseSha: SERVING_SHA,
          releaseRoot: input.servingReleaseRoot,
          runtimeGeneration: servingGen,
          definitionCanonical: true,
        },
      },
      predecessorBindings: { 'fixture-api': predecessorBinding },
      operations: [],
      observation: 'complete',
      handoff: null,
      timeline: null,
      servingGeneration: 'target',
      interruptionMs: 0,
      activatedAt: NOW,
    },
  };
}

async function commitBuild(publisherRoot: string, chunk: string): Promise<string> {
  const build = path.join(publisherRoot, 'scripts/build.ts');
  const source = await readFile(build, 'utf8');
  if (!source.includes(CHUNK_LINE)) await writeFile(build, `${source}\n${CHUNK_LINE}\n`);
  await writeFile(path.join(publisherRoot, 'chunk-name.txt'), `${chunk}\n`);
  await git(publisherRoot, 'add', 'scripts/build.ts', 'chunk-name.txt');
  await git(publisherRoot, 'commit', '-m', `build ${chunk}`);
  await git(publisherRoot, 'push', 'origin', 'main');
  return git(publisherRoot, 'rev-parse', 'HEAD');
}

describe('historical retired 0.309.x process fields in predecessorBindings', () => {
  test('accepts sealed stopExitPolicy, interpreterArgs, and restart inside predecessorBindings while verifying digest and preserving canonical bytes', () => {
    const stateRoot = '/srv/example-app/state';
    const servingReleaseRoot = `/srv/example-app/releases/${SERVING_SHA}`;
    const predecessorReleaseRoot = `/srv/example-app/releases/${PREDECESSOR_SHA}`;
    const retiredFields: {
      stopExitPolicy: { kind: 'signal-exit-code'; codes: Array<130 | 143> };
      interpreterArgs: string[];
      restart: {
        maxMemoryBytes: number;
        minUptimeMs: number;
        maxRestarts: number;
        backoffMs: number;
      };
    } = {
      stopExitPolicy: {
        kind: 'signal-exit-code',
        codes: [130, 143],
      },
      interpreterArgs: ['--bun'],
      restart: {
        maxMemoryBytes: 1_073_741_824,
        minUptimeMs: 60_000,
        maxRestarts: 10,
        backoffMs: 100,
      },
    };
    const { servingGen, servingBinding, activation } = sampleServingActivation({
      servingReleaseRoot,
      predecessorReleaseRoot,
      stateRoot,
      predecessorProcessExtras: retiredFields,
      predecessorBootExtras: { launch: 'command', interpreterArgs: ['--bun'] },
    });

    const parsedActivation = ProcessActivationEvidenceSchema.parse(activation);
    expect(
      parsedActivation.predecessorBindings?.['fixture-api']?.runtimeGeneration?.process
        .stopExitPolicy,
    ).toEqual(retiredFields.stopExitPolicy);
    expect(
      parsedActivation.predecessorBindings?.['fixture-api']?.runtimeGeneration?.process
        .interpreterArgs,
    ).toEqual(retiredFields.interpreterArgs);
    expect(
      parsedActivation.predecessorBindings?.['fixture-api']?.runtimeGeneration?.process
        .restart,
    ).toEqual(retiredFields.restart);
    expect(canonicalDigest(parsedActivation)).toBe(canonicalDigest(activation));

    const metadata = ReleaseMetadataSchema.parse({
      runtimeGenerations: { 'fixture-api': servingGen },
      sha: SERVING_SHA,
      subject: 'systemd migration release',
      runtime: { name: 'bun', version: '1.4.5', lockfileSha256: DIGEST },
      preparedAt: NOW,
      previousSha: PREDECESSOR_SHA,
      activatedAt: NOW,
      logOffsets: { 'fixture-api': { error: 0, combined: 0 } },
      preflightProbes: {},
      gateEvidence: { mode: 'executed', reason: 'test', gates: [] },
      processActivation: activation,
      processActivationIntent: null,
      routeCheckpoints: null,
    });
    expect(metadata.processActivation?.predecessorBindings?.['fixture-api']?.sha).toBe(
      PREDECESSOR_SHA,
    );

    const retention = ReleaseRetentionMetadataSchema.parse(metadata);
    expect(retention.processActivation?.predecessorBindings?.['fixture-api']?.sha).toBe(
      PREDECESSOR_SHA,
    );

    const verification = ReleaseVerificationSchema.parse({
      sha: SERVING_SHA,
      verifiedAt: NOW,
      logWindow: 'activation',
      runtime: { name: 'bun', version: '1.4.5', lockfileSha256: DIGEST },
      capabilities: {},
      processes: { 'fixture-api': 'online' },
      processActions: { 'fixture-api': 'reconcile' },
      processDecisions: {
        'fixture-api': { action: 'reconcile', reason: 'target-binding-change' },
      },
      processBindings: { 'fixture-api': servingBinding },
      processActivation: activation,
      probes: {},
      plan: null,
      operations: [],
    });
    expect(canonicalDigest(verification.processActivation)).toBe(
      canonicalDigest(metadata.processActivation),
    );
  });

  test('rejects tampered bytes in historical predecessorBindings with Runtime generation digest differs', () => {
    const stateRoot = '/srv/example-app/state';
    const servingReleaseRoot = `/srv/example-app/releases/${SERVING_SHA}`;
    const predecessorReleaseRoot = `/srv/example-app/releases/${PREDECESSOR_SHA}`;
    const { activation } = sampleServingActivation({
      servingReleaseRoot,
      predecessorReleaseRoot,
      stateRoot,
      predecessorProcessExtras: {
        stopExitPolicy: { kind: 'signal-exit-code', codes: [130] },
        interpreterArgs: ['--bun'],
        restart: { maxRestarts: 10 },
      },
      predecessorBootExtras: { launch: 'command' },
    });

    const mutations: Array<(target: typeof activation) => void> = [
      (target) => {
        Reflect.set(
          target.predecessorBindings['fixture-api'].runtimeGeneration.process,
          'stopExitPolicy',
          { kind: 'signal-exit-code', codes: [143] },
        );
      },
      (target) => {
        Reflect.set(
          target.predecessorBindings['fixture-api'].runtimeGeneration.process,
          'interpreterArgs',
          ['--smol'],
        );
      },
      (target) => {
        Reflect.set(
          target.predecessorBindings['fixture-api'].runtimeGeneration.process,
          'restart',
          { maxRestarts: 11 },
        );
      },
    ];

    for (const mutate of mutations) {
      const tampered = structuredClone(activation);
      mutate(tampered);
      const parsed = ProcessActivationEvidenceSchema.safeParse(tampered);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(
          parsed.error.issues.some(
            (issue) => issue.message === 'Runtime generation digest differs',
          ),
        ).toBe(true);
      }
    }
  });

  test('continues rejecting retired 0.309.x fields on new declarations, active bindings, snapshots, intents, and unknown keys inside predecessorBindings', () => {
    const stateRoot = '/srv/example-app/state';
    const servingReleaseRoot = `/srv/example-app/releases/${SERVING_SHA}`;
    const predecessorReleaseRoot = `/srv/example-app/releases/${PREDECESSOR_SHA}`;
    const retiredGen = sealGeneration({
      sha: SERVING_SHA,
      releaseRoot: servingReleaseRoot,
      stateRoot,
      processExtras: {
        stopExitPolicy: { kind: 'signal-exit-code', codes: [130] },
        interpreterArgs: ['--bun'],
        restart: { maxRestarts: 10 },
      },
    });

    expect(ReleaseProcessSchema.safeParse(retiredGen.process).success).toBe(false);
    expect(RuntimeGenerationSchema.safeParse(retiredGen).success).toBe(false);

    const { activation, servingBinding } = sampleServingActivation({
      servingReleaseRoot,
      predecessorReleaseRoot,
      stateRoot,
      predecessorProcessExtras: {
        stopExitPolicy: { kind: 'signal-exit-code', codes: [130] },
      },
    });

    const badActiveBinding = {
      ...servingBinding,
      runtimeGeneration: retiredGen,
    };
    const badBindingsActivation = {
      ...activation,
      bindings: { 'fixture-api': badActiveBinding },
      activationSet: {
        schema: 'activation-set/v1',
        logicalReleaseSha: SERVING_SHA,
        bindings: { 'fixture-api': badActiveBinding },
        digest: canonicalDigestPure({
          schema: 'activation-set/v1',
          logicalReleaseSha: SERVING_SHA,
          bindings: { 'fixture-api': badActiveBinding },
        }),
      },
    };
    expect(ProcessActivationEvidenceSchema.safeParse(badBindingsActivation).success).toBe(
      false,
    );

    const badAfterActivation = {
      ...activation,
      after: {
        'fixture-api': {
          ...activation.after['fixture-api'],
          runtimeGeneration: retiredGen,
        },
      },
    };
    expect(ProcessActivationEvidenceSchema.safeParse(badAfterActivation).success).toBe(
      false,
    );

    const badBeforeActivation = {
      ...activation,
      before: {
        'fixture-api': {
          ...activation.after['fixture-api'],
          runtimeGeneration: retiredGen,
        },
      },
    };
    expect(ProcessActivationEvidenceSchema.safeParse(badBeforeActivation).success).toBe(
      false,
    );

    expect(
      ProcessActivationIntentSchema.safeParse({
        schemaVersion: 1,
        planDigest: DIGEST,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['fixture-api'],
        actions: { 'fixture-api': 'reconcile' },
        decisions: {
          'fixture-api': { action: 'reconcile', reason: 'target-binding-change' },
        },
        intendedBindings: { 'fixture-api': badActiveBinding },
        previousBindings: { 'fixture-api': servingBinding },
        before: {},
        createdAt: NOW,
      }).success,
    ).toBe(false);

    expect(
      ProcessActivationIntentSchema.safeParse({
        schemaVersion: 1,
        planDigest: DIGEST,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['fixture-api'],
        actions: { 'fixture-api': 'reconcile' },
        decisions: {
          'fixture-api': { action: 'reconcile', reason: 'target-binding-change' },
        },
        intendedBindings: { 'fixture-api': servingBinding },
        previousBindings: { 'fixture-api': badActiveBinding },
        before: {},
        createdAt: NOW,
      }).success,
    ).toBe(false);

    const unknownLegacyGen = sealGeneration({
      sha: PREDECESSOR_SHA,
      releaseRoot: predecessorReleaseRoot,
      stateRoot,
      processExtras: { legacySupervisorMode: 'fork' },
    });
    const unknownParsed = HistoricalRuntimeGenerationSchema.safeParse(unknownLegacyGen);
    expect(unknownParsed.success).toBe(false);
    if (!unknownParsed.success) {
      expect(
        unknownParsed.error.issues.some((issue) => issue.code === 'unrecognized_keys'),
      ).toBe(true);
    }

    const malformedStopPolicy = sealGeneration({
      sha: PREDECESSOR_SHA,
      releaseRoot: predecessorReleaseRoot,
      stateRoot,
      processExtras: { stopExitPolicy: { kind: 'signal-exit-code', codes: [9] } },
    });
    expect(HistoricalRuntimeGenerationSchema.safeParse(malformedStopPolicy).success).toBe(
      false,
    );
  });

  test('observation projection does not emit state-newer-than-reader for historical 0.309.x fields inside predecessorBindings while still flagging real future keys', () => {
    const stateRoot = '/srv/example-app/state';
    const servingReleaseRoot = `/srv/example-app/releases/${SERVING_SHA}`;
    const predecessorReleaseRoot = `/srv/example-app/releases/${PREDECESSOR_SHA}`;
    const { activation } = sampleServingActivation({
      servingReleaseRoot,
      predecessorReleaseRoot,
      stateRoot,
      predecessorProcessExtras: {
        stopExitPolicy: { kind: 'signal-exit-code', codes: [130] },
        interpreterArgs: ['--bun'],
        restart: { maxRestarts: 10 },
      },
      predecessorBootExtras: { launch: 'command' },
    });

    const wrap = (processActivation: Record<string, unknown>) => ({
      schema: 'node-release-observation-page/v1',
      status: 'ok',
      records: [
        {
          schema: 'node-release-observation-event/v1',
          sequence: 1,
          cursor: `nro1_${'a'.repeat(43)}`,
          identity: {
            schemaVersion: 1,
            projectId: 'example-app',
            deploymentId: 'primary',
            environment: 'production',
          },
          ownerCursor: 'v1-00000000000000000001',
          eventId: `release-verified-${DIGEST}`,
          invocationId: '10000000-0000-4000-8000-000000000001',
          attemptId: '20000000-0000-4000-8000-000000000002',
          sha: SERVING_SHA,
          event: {
            eventId: `release-verified-${DIGEST}`,
            eventType: 'release.verified/v4',
            occurredAt: NOW,
            observation: {
              schemaVersion: 1,
              projectId: 'example-app',
              deploymentId: 'primary',
              environment: 'production',
            },
            invocationId: '10000000-0000-4000-8000-000000000001',
            attemptId: '20000000-0000-4000-8000-000000000002',
            sha: SERVING_SHA,
            payload: {
              schemaVersion: 4,
              receipt: {
                schemaVersion: 1,
                sha256: DIGEST,
                attemptId: '20000000-0000-4000-8000-000000000002',
              },
              previousSha: PREDECESSOR_SHA,
              candidate: { digest: DIGEST, reused: false },
              verifiedAt: NOW,
              durationMs: 120,
              plannedStages: null,
              stages: [],
              availability: {
                status: 'not-measured',
                targetBindingStrategy: 'disruptive',
                interruptionMs: null,
              },
              processActivation,
              servingDigest: null,
              publication: null,
              releaseIntent: { status: 'not-provided' },
              releaseContent: {
                status: 'unavailable',
                reason: 'source-not-captured',
              },
            },
          },
          receiptReference: null,
          logReference: null,
        },
      ],
      byteLength: 512,
      nextCursor: `nro1_${'a'.repeat(43)}`,
    });

    const historicalPage = NodeReleaseObservationPageSchema.parse(wrap(activation));
    expect(historicalPage.status).toBe('ok');
    if (historicalPage.status !== 'ok') throw new Error('expected ok page');
    expect(historicalPage.notice).toBeUndefined();

    const futureActivation = sampleServingActivation({
      servingReleaseRoot,
      predecessorReleaseRoot,
      stateRoot,
      predecessorProcessExtras: {
        stopExitPolicy: { kind: 'signal-exit-code', codes: [130], futureFlag: true },
        futureProcessField: 'v-next',
      },
    }).activation;
    const futurePage = NodeReleaseObservationPageSchema.parse(wrap(futureActivation));
    expect(futurePage.status).toBe('ok');
    if (futurePage.status !== 'ok') throw new Error('expected ok page');
    expect(futurePage.notice).toEqual({
      kind: 'state-newer-than-reader',
      unknownKeys: [
        'event.payload.processActivation.predecessorBindings.*.runtimeGeneration.process.futureProcessField',
        'event.payload.processActivation.predecessorBindings.*.runtimeGeneration.process.stopExitPolicy.futureFlag',
      ],
    });
  });

  test('full prepare, activate, verify, and cleanup pipeline succeeds over a serving release whose predecessorBindings carries historical stopExitPolicy', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 3 });
    const fixtureProcess = fixture.project.processes.at(0);
    if (!fixtureProcess) throw new Error('Fixture process is required');
    const unit = 'fixture-api.service';
    let observation: SystemdUnitObservation = {
      unit,
      state: 'inactive',
      loadState: 'loaded',
      activeState: 'inactive',
      subState: 'dead',
      pid: 0,
      restartCount: 0,
      startedAt: 0,
      runtime: null,
    };
    let pending: {
      generation: RuntimeGeneration;
      environment: Record<string, string>;
    } | null = null;
    let sequence = 100;
    const driver: SystemdSupervisorDriver = {
      async observe() {
        return observation;
      },
      async writeBinding(context, name, environment) {
        const sha = environment.DEVKIT_RELEASE_SHA;
        const releaseRoot = environment.DEVKIT_RELEASE_ROOT;
        if (!sha || !releaseRoot) throw new Error('Fixture binding identity missing');
        const generation = await readRuntimeGeneration(context, name, {
          sha,
          releaseRoot,
        });
        pending = {
          generation,
          environment: generationEnvironment(context, name, {
            sha,
            releaseRoot,
            runtimeGeneration: generation,
            releaseEnvironment: environment,
          }),
        };
      },
      async restart() {
        if (!pending) throw new Error('Fixture restart has no owned binding');
        sequence++;
        const { generation, environment } = pending;
        const executable = generation.boot.interpreter ?? generation.boot.executable;
        observation = {
          unit,
          state: 'active',
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          pid: sequence,
          restartCount: sequence - 100,
          startedAt: sequence,
          startTime: {
            status: 'known',
            value: sequence,
            domain: 'unix-epoch',
            unit: 'milliseconds',
          },
          runtime: {
            environment,
            cwd: generation.boot.cwd,
            executable,
            argv: [
              executable,
              ...(generation.boot.interpreter ? [generation.boot.executable] : []),
              ...generation.boot.args,
            ],
          },
        };
      },
      async stop() {
        observation = {
          ...observation,
          state: 'inactive',
          activeState: 'inactive',
          pid: 0,
          runtime: null,
        };
      },
    };
    const project = boundReleaseProject({
      ...fixture.project,
      database: undefined,
      processSupervisor: createSystemdSupervisor({
        processes: { 'fixture-api': { unit } },
        driver,
        stabilityWindowMs: 0,
        pollIntervalMs: 1,
      }),
      processes: [
        {
          ...fixtureProcess,
          outputs: ['build-output', 'site'],
          previousBuildAssets: [ASSETS],
          statePathsEnv: {},
        },
      ],
    });
    const plan = ComponentReleasePlanSchema.parse({
      ...fixtureReleasePlan,
      databaseImpact: false,
      outputs: ['build-output', 'site'],
      processOutputs: { 'fixture-api': ['build-output', 'site'] },
    });

    const firstSha = await commitBuild(fixture.publisherRoot, 'first');
    const firstOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      sha: firstSha,
      project,
      processMode: 'supervisor',
      plan,
    });
    await runRelease(firstOptions);

    /*
     * Inject a sealed 0.309.x predecessor into release 1's serving `.release.json` and
     * verification receipt, matching a migration release whose active bindings are clean
     * systemd bindings while `predecessorBindings` records the retired predecessor.
     */
    const firstLayout = createReleaseLayout(firstOptions);
    const firstRaw = JSON.parse(await readFile(firstLayout.metadataPath, 'utf8'));
    expect(firstRaw.processActivation.bindings['fixture-api'].sha).toBe(firstSha);
    const predecessorRoot = path.join(firstLayout.releasesRoot, PREDECESSOR_SHA);
    const historicalPredecessorGen = sealGeneration({
      sha: PREDECESSOR_SHA,
      releaseRoot: predecessorRoot,
      stateRoot: firstLayout.stateRoot,
      processExtras: {
        stopExitPolicy: { kind: 'signal-exit-code', codes: [130] },
        interpreterArgs: ['--bun'],
        restart: {
          maxMemoryBytes: 1_073_741_824,
          minUptimeMs: 60_000,
          maxRestarts: 10,
          backoffMs: 100,
        },
      },
      bootExtras: { launch: 'command' },
    });
    const predecessorBindings = {
      'fixture-api': {
        sha: PREDECESSOR_SHA,
        releaseRoot: predecessorRoot,
        outputs: { 'build-output': DIGEST, site: DIGEST },
        runtimeGeneration: historicalPredecessorGen,
      },
    };
    firstRaw.processActivation.predecessorBindings = predecessorBindings;
    await writeFile(firstLayout.metadataPath, `${JSON.stringify(firstRaw, null, 2)}\n`);

    const verificationPath = path.join(
      firstLayout.stateRoot,
      project.verificationReportFile,
    );
    const verificationRaw = JSON.parse(await readFile(verificationPath, 'utf8'));
    verificationRaw.processActivation.predecessorBindings = predecessorBindings;
    await writeFile(verificationPath, `${JSON.stringify(verificationRaw, null, 2)}\n`);

    /* Direct readers on the serving migration release succeed. */
    const reread = await readReleaseMetadata(firstLayout);
    expect(
      reread.processActivation?.predecessorBindings?.['fixture-api']?.runtimeGeneration
        ?.process.stopExitPolicy,
    ).toEqual({ kind: 'signal-exit-code', codes: [130] });
    const rereadRetention = await readReleaseRetentionMetadata(firstLayout);
    expect(
      rereadRetention.processActivation?.predecessorBindings?.['fixture-api']?.sha,
    ).toBe(PREDECESSOR_SHA);

    /* Standalone verify of the serving migration release also succeeds. */
    await runRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'verify',
        sha: firstSha,
        project,
        processMode: 'supervisor',
        plan,
      }),
    );

    /* Next forward release reads the serving `.release.json` in prepare (previousBuildAssets)
     * and activate (recordPreviousBindings), activates, verifies, and cleans up cleanly. */
    const secondSha = await commitBuild(fixture.publisherRoot, 'second');
    const secondOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      sha: secondSha,
      project,
      processMode: 'supervisor',
      plan,
    });
    await runRelease(secondOptions);

    const secondLayout = createReleaseLayout(secondOptions);
    const attempt = ReleaseAttemptSchema.parse(
      await Bun.file(secondLayout.attemptReportPath).json(),
    );
    expect(attempt.status).toBe('verified');

    const secondAssetsDir = path.join(secondLayout.releaseRoot, ASSETS);
    expect((await readdir(secondAssetsDir)).sort()).toContain('chunk-first.js');
    expect(await readPreviousBuildAssetsManifest(secondAssetsDir)).toMatchObject({
      from: firstSha,
      files: [{ path: 'chunk-first.js' }],
    });

    /* After the second release, its predecessorBindings now records release 1's clean binding. */
    const secondMetadata = await readReleaseMetadata(secondLayout);
    const newPredecessor =
      secondMetadata.processActivation?.predecessorBindings?.['fixture-api'];
    expect(newPredecessor?.sha).toBe(firstSha);
    expect(newPredecessor?.runtimeGeneration?.process.stopExitPolicy).toBeUndefined();
    expect(newPredecessor?.runtimeGeneration?.process.interpreterArgs).toBeUndefined();
    expect(newPredecessor?.runtimeGeneration?.process.restart).toBeUndefined();
  });
});
