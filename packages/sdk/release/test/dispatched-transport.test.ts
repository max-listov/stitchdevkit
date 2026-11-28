import { afterEach, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import { ReleaseLifecycleReceiptSchema } from '../src/engine/outcome-schema.ts';
import { TransportGateEvidenceSchema } from '../src/engine/schema-core.ts';
import { ReleasePrewarmEvidenceSchema } from '../src/release/result-schema.ts';
import { deployProject, resolveRequestedPlan } from '../src/runner/auto-deploy.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

const originalRunId = Bun.env.GITHUB_RUN_ID;

afterEach(() => {
  if (originalRunId === undefined) delete Bun.env.GITHUB_RUN_ID;
  else Bun.env.GITHUB_RUN_ID = originalRunId;
});

// Immutable v2 receipts remain readable; this fixture never invokes the current issuer.
async function writeHistoricalHostedEvidence(input: {
  projectRoot: string;
  outputPath: string;
  gates: string[];
  startedAt: Date;
  environment: Record<string, string>;
}) {
  const sha = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: input.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  const finishedAt = new Date();
  const evidence = TransportGateEvidenceSchema.parse({
    schemaVersion: 2,
    sha,
    gates: input.gates,
    timing: {
      id: 'source-gates',
      startedAt: input.startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - input.startedAt.getTime(),
    },
    provenance: {
      kind: 'github-actions',
      runId: input.environment.GITHUB_RUN_ID,
      runAttempt: input.environment.GITHUB_RUN_ATTEMPT,
      repository: input.environment.GITHUB_REPOSITORY,
      workflowRef: input.environment.GITHUB_WORKFLOW_REF,
    },
  });
  await Bun.write(input.outputPath, `${canonicalJson(evidence)}\n`);
  return evidence;
}

const HOSTED_ENVIRONMENT = {
  GITHUB_RUN_ID: '31500000001',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_REPOSITORY: 'example/loopback',
  GITHUB_WORKFLOW_REF: 'example/loopback/.github/workflows/deploy.yml@refs/heads/main',
};

describe('dispatched transport inside its own Actions run', () => {
  test('direct transport executes declared source gates once on the operator', async () => {
    const fixture = await createLoopbackDeployFixture({ sourceGate: true });
    const markerPath = path.join(fixture.runtimeRoot, 'operator-source-gate-runs');

    const result = await executeDeployTransport({
      config: fixture.config,
      sha: fixture.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      mode: 'direct',
      startedAt: new Date(),
      orchestration: [],
      executables: fixture.executables,
    });

    expect(result.status).toBe('succeeded');
    expect(await readFile(markerPath, 'utf8')).toBe('ran\n');
    const receipt = ReleaseLifecycleReceiptSchema.parse(
      JSON.parse(
        await readFile(
          path.join(fixture.runtimeRoot, 'state/runtime/receipts', `${fixture.sha}.json`),
          'utf8',
        ),
      ),
    );
    expect(receipt.gateEvidence).toMatchObject({
      mode: 'split-executed',
      sourceGates: ['service-gate'],
      targetGates: [],
      provenance: { kind: 'direct-operator', executor: 'operator-node' },
    });
    expect(result.orchestration.map((entry) => entry.id)).toContain('source-gates');
    expect(result.orchestration.map((entry) => entry.id)).toContain('prewarm');
  }, 300_000);

  test('records the real prewarm and source-gate overlap in the result', async () => {
    const fixture = await createLoopbackDeployFixture();
    const prewarmStartedAt = new Date(Date.now() - 2_000);
    const gateStartedAt = new Date(Date.now() - 1_500);
    const evidencePath = path.join(fixture.artifactRoot, 'gate-evidence.json');
    const gateEvidence = await writeHistoricalHostedEvidence({
      projectRoot: fixture.projectRoot,
      outputPath: evidencePath,
      gates: ['service-gate'],
      startedAt: gateStartedAt,
      environment: HOSTED_ENVIRONMENT,
    });
    const prewarmFinishedAt = new Date(gateStartedAt.getTime() + 1_000);
    const prewarmPath = path.join(fixture.root, 'prewarm-evidence.json');
    await Bun.write(
      prewarmPath,
      `${canonicalJson(
        ReleasePrewarmEvidenceSchema.parse({
          schemaVersion: 1,
          sha: fixture.sha,
          timing: {
            id: 'prewarm',
            startedAt: prewarmStartedAt.toISOString(),
            finishedAt: prewarmFinishedAt.toISOString(),
            durationMs: prewarmFinishedAt.getTime() - prewarmStartedAt.getTime(),
          },
          provenance: gateEvidence.provenance,
        }),
      )}\n`,
    );
    Bun.env.GITHUB_RUN_ID = HOSTED_ENVIRONMENT.GITHUB_RUN_ID;

    const result = await deployProject(
      fixture.config,
      {
        mode: 'dispatched',
        forceFull: false,
        dirty: false,
        repairHistory: false,
        json: false,
        gateEvidencePath: evidencePath,
        prewarmEvidencePath: prewarmPath,
      },
      fixture.executables,
    );

    const prewarm = result.orchestration.find((timing) => timing.id === 'prewarm');
    const gates = result.orchestration.find((timing) => timing.id === 'source-gates');
    expect(prewarm).toBeDefined();
    expect(gates).toBeDefined();
    if (!prewarm || !gates) throw new Error('Parallel orchestration evidence is missing');
    expect(new Date(prewarm.finishedAt).getTime()).toBeGreaterThan(
      new Date(gates.startedAt).getTime(),
    );
    expect(result.startedAt).toBe(prewarm.startedAt);
    expect(result.durationMs).toBeGreaterThanOrEqual(prewarm.durationMs);
  }, 300_000);

  test('gates the build-in-place candidate here and keeps the runner as a witness', async () => {
    const fixture = await createLoopbackDeployFixture();
    /*
     * The canonical consumer shape: the workflow writes evidence inside the
     * artifact root, and building the artifact starts by removing that root.
     * One consumer's very first dispatched release died here on ENOENT.
     */
    const evidencePath = path.join(fixture.artifactRoot, 'gate-evidence.json');
    const written = await writeHistoricalHostedEvidence({
      projectRoot: fixture.projectRoot,
      outputPath: evidencePath,
      gates: ['project-gate'],
      startedAt: new Date(),
      environment: HOSTED_ENVIRONMENT,
    });
    Bun.env.GITHUB_RUN_ID = HOSTED_ENVIRONMENT.GITHUB_RUN_ID;

    const result = await executeDeployTransport({
      config: fixture.config,
      sha: fixture.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      mode: 'dispatched',
      startedAt: new Date(),
      orchestration: [],
      gateEvidencePath: evidencePath,
      executables: fixture.executables,
    });

    expect(result).toMatchObject({
      status: 'succeeded',
      transport: 'dispatched',
      runId: HOSTED_ENVIRONMENT.GITHUB_RUN_ID,
    });
    const receipt = ReleaseLifecycleReceiptSchema.parse(
      JSON.parse(
        await readFile(
          path.join(fixture.runtimeRoot, 'state/runtime/receipts', `${fixture.sha}.json`),
          'utf8',
        ),
      ),
    );
    /*
     * This deployment builds on the node, so the hosted run gated a different
     * build of the same revision. Its evidence is kept as the witness it is,
     * and the gates that answer for these bytes ran here.
     */
    expect(receipt.gateEvidence).toMatchObject({
      mode: 'executed',
      witness: {
        kind: 'github-actions',
        runId: HOSTED_ENVIRONMENT.GITHUB_RUN_ID,
      },
    });
    /* The workflow's own evidence file survives the artifact root being rebuilt. */
    expect(
      JSON.parse(
        await readFile(path.join(fixture.artifactRoot, 'gate-evidence.json'), 'utf8'),
      ),
    ).toEqual(written);
  });

  test('the plan a run gates is the plan its deploy executes, intent included', async () => {
    const fixture = await createLoopbackDeployFixture();

    const resolved = await resolveRequestedPlan(
      fixture.config,
      { mode: 'direct', forceFull: true, dirty: false },
      { ssh: fixture.executables.ssh },
    );
    expect(resolved.targetSha).toBe(fixture.sha);
    expect(resolved.plan.kind).toBe('full');
    expect(resolved.plan.gates).toEqual(['service-gate']);

    /*
     * The round trip that once failed a consumer: the operator resolves with
     * an intent, the run re-resolves with the same intent — over identical
     * inputs the derivation is deterministic down to its reason. Losing the
     * intent at the dispatch boundary is what made the reasons diverge.
     */
    const rederived = await resolveRequestedPlan(
      fixture.config,
      { mode: 'direct', forceFull: true, dirty: false },
      { ssh: fixture.executables.ssh },
    );
    expect(canonicalJson(rederived.plan)).toBe(canonicalJson(resolved.plan));

    /* The gate step consumes exactly this plan and attests exactly its gates. */
    const evidencePath = path.join(fixture.artifactRoot, 'gate-evidence.json');
    const written = await writeHistoricalHostedEvidence({
      projectRoot: fixture.projectRoot,
      outputPath: evidencePath,
      gates: resolved.plan.gates,
      startedAt: new Date(),
      environment: HOSTED_ENVIRONMENT,
    });
    expect(written.gates).toEqual(['service-gate']);

    /*
     * And through production: the dispatched deploy executes this exact plan,
     * the receipt reports it back, and the post-run comparison passes — the
     * full requested-plan → production-receipt round trip.
     */
    Bun.env.GITHUB_RUN_ID = HOSTED_ENVIRONMENT.GITHUB_RUN_ID;
    const result = await executeDeployTransport({
      config: fixture.config,
      sha: fixture.sha,
      activeSha: null,
      plan: resolved.plan,
      mode: 'dispatched',
      startedAt: new Date(),
      orchestration: [],
      gateEvidencePath: evidencePath,
      executables: fixture.executables,
    });
    expect(result.status).toBe('succeeded');
    expect(canonicalJson(result.plan)).toBe(canonicalJson(resolved.plan));
  });

  test('refuses to run outside the Actions run that owns it', async () => {
    const fixture = await createLoopbackDeployFixture();
    delete Bun.env.GITHUB_RUN_ID;

    await expect(
      executeDeployTransport({
        config: fixture.config,
        sha: fixture.sha,
        activeSha: null,
        plan: loopbackReleasePlan,
        mode: 'dispatched',
        startedAt: new Date(),
        orchestration: [],
        executables: fixture.executables,
      }),
    ).rejects.toThrow('GITHUB_RUN_ID is missing');
  });

  test('refuses an unpublished commit instead of pushing with a read-only token', async () => {
    const fixture = await createLoopbackDeployFixture();
    await Bun.write(path.join(fixture.projectRoot, 'extra.txt'), 'unpublished\n');
    const git = async (...args: string[]) => {
      return await requireProcess(['git', ...args], fixture.projectRoot);
    };
    await git('add', 'extra.txt');
    await git('commit', '-m', 'unpublished change');
    const unpublishedSha = await git('rev-parse', 'HEAD');
    Bun.env.GITHUB_RUN_ID = HOSTED_ENVIRONMENT.GITHUB_RUN_ID;

    await expect(
      executeDeployTransport({
        config: fixture.config,
        sha: unpublishedSha,
        activeSha: null,
        plan: loopbackReleasePlan,
        mode: 'dispatched',
        startedAt: new Date(),
        orchestration: [],
        executables: fixture.executables,
      }),
    ).rejects.toThrow('expects published');
  });
});
