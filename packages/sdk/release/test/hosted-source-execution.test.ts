import { expect, test } from 'bun:test';
import path from 'node:path';
import { fileSha256 } from 'stitchdevkit';
import { buildReleaseArtifact } from '../src/artifact/bundle.ts';
import { executeReleaseGates } from '../src/plan/gate-execution.ts';
import { releaseRunnerProgram } from '../src/runner/release-runner-program.ts';
import {
  hostedRunnerDigest,
  writeTransportGateEvidence,
} from '../src/transports/gate-evidence.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

const environment = {
  GITHUB_RUN_ID: '999111',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_REPOSITORY: 'example/loopback',
  GITHUB_WORKFLOW_REF: 'example/loopback/.github/workflows/deploy.yml@refs/heads/main',
};

test('hosted issued source execution binds the same runner bytes and satisfies the target once', async () => {
  const fixture = await createLoopbackDeployFixture({ sourceGate: true });
  await buildReleaseArtifact(fixture.config, fixture.sha);
  expect(await hostedRunnerDigest(releaseRunnerProgram(fixture.config))).toBe(
    await fileSha256(path.join(fixture.artifactRoot, 'release-runner.js')),
  );
  const execution = await executeReleaseGates({
    project: fixture.config.project,
    projectRoot: fixture.projectRoot,
    plan: loopbackReleasePlan,
    executing: 'source',
  });
  const outputPath = path.join(fixture.artifactRoot, 'gate-evidence.json');
  const evidence = await writeTransportGateEvidence({
    project: fixture.config.project,
    projectRoot: fixture.projectRoot,
    runner: fixture.config,
    execution,
    outputPath,
    startedAt: new Date(),
    environment,
  });
  expect(evidence.schemaVersion).toBe(4);
  const old = Bun.env.GITHUB_RUN_ID;
  Bun.env.GITHUB_RUN_ID = environment.GITHUB_RUN_ID;
  try {
    const result = await executeDeployTransport({
      config: fixture.config,
      sha: fixture.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      mode: 'dispatched',
      gateEvidencePath: outputPath,
      startedAt: new Date(),
      orchestration: [],
      executables: fixture.executables,
    });
    expect(result.status).toBe('succeeded');
    expect(
      await Bun.file(path.join(fixture.runtimeRoot, 'operator-source-gate-runs')).text(),
    ).toBe('ran\n');
  } finally {
    if (old === undefined) delete Bun.env.GITHUB_RUN_ID;
    else Bun.env.GITHUB_RUN_ID = old;
  }
  await expect(
    writeTransportGateEvidence({
      project: fixture.config.project,
      projectRoot: fixture.projectRoot,
      runner: fixture.config,
      execution: { ...execution },
      outputPath,
      startedAt: new Date(),
      environment,
    }),
  ).rejects.toThrow('engine-issued');
}, 300_000);
