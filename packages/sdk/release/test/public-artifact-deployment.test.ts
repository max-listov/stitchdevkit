import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  computeArtifactIdentity,
  computeReleaseIdentity,
  DeployRequestSchema,
  deployProject,
  executeReleaseGates,
  resolveRequestedPlan,
} from 'stitchdevkit/release';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

test('ordinary public API carries producer bytes through canonical deploy and repeat', async () => {
  const host = await createLoopbackDeployFixture({
    artifactDelivery: true,
    supervisedProcesses: true,
  });
  const request = DeployRequestSchema.parse({ mode: 'direct' });
  const planned = await resolveRequestedPlan(host.config, request, host.executables);
  const built = await runProcess(['bun', 'scripts/build.ts'], host.projectRoot);
  expect(built.exitCode).toBe(0);
  const artifact = {
    identity: computeArtifactIdentity({
      release: computeReleaseIdentity({
        sha: planned.targetSha,
        buildInputFingerprints: {},
      }),
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    }),
    gates: await executeReleaseGates({
      project: host.config.project,
      projectRoot: host.projectRoot,
      plan: planned.plan,
    }),
  };
  const result = await deployProject(
    host.config,
    request,
    host.executables,
    undefined,
    artifact,
  );
  expect(result.status).toBe('succeeded');
  expect(result.sha).toBe(planned.targetSha);
  expect(
    await readFile(path.join(host.runtimeRoot, 'current', 'build-output'), 'utf8'),
  ).toBe('built');
  expect(
    await deployProject(host.config, request, host.executables, undefined, artifact),
  ).toMatchObject({ status: 'no-op', sha: planned.targetSha });
  await expect(
    deployProject(
      host.config,
      DeployRequestSchema.parse({ mode: 'direct', dirty: true }),
      host.executables,
      undefined,
      artifact,
    ),
  ).rejects.toThrow('artifact-delivery-requires-committed-direct-or-local-deploy');
  await expect(
    deployProject(host.config, request, host.executables, undefined, {
      ...artifact,
      identity: computeArtifactIdentity({
        ...artifact.identity,
        release: computeReleaseIdentity({
          sha: 'f'.repeat(40),
          buildInputFingerprints: {},
        }),
      }),
    }),
  ).rejects.toThrow('artifact-delivery-source-identity-mismatch');
}, 300_000);
