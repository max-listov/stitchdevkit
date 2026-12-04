import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { STAGE_OUTPUT_MAX_BYTES } from '../src/engine/command.ts';
import { ActiveReleaseControlSchema } from '../src/engine/control.ts';
import { ProductPublicationSchema } from '../src/product/product-release-contract.ts';
import {
  initializeProductReleaseRegistry,
  publishProductRelease,
  sealProductReleaseTarget,
} from '../src/product/product-release-registry.ts';
import {
  inspectLocalSupersededVersion,
  inspectRemoteSupersededVersion,
  inspectSupersededProductVersion,
} from '../src/product/product-superseded-state.ts';
import {
  DIGEST_A,
  DIGEST_B,
  NOW_ISO,
  SHA_A,
  SHA_B,
  sampleArtifact,
  sampleAttempt,
  sampleReceipt,
  sampleRelease,
  writeAttemptFile,
} from './failed-release-inspection-helpers.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();

describe('4-fact superseded deployment inspection (local and remote SSH projection)', () => {
  test('agrees between local disk and remote SSH projection across every verdict and precedence edge', async () => {
    const host = await createLoopbackDeployFixture();
    const freshLayout = async () => {
      const root = await tempRoot('superseded-state-');
      const runtimeRoot = path.join(root, 'runtime');
      const registryFile = path.join(root, 'product-release-registry.json');
      await mkdir(runtimeRoot, { recursive: true });
      await initializeProductReleaseRegistry(registryFile);
      return { runtimeRoot, registryFile };
    };
    const inspectBoth = async (
      runtimeRoot: string,
      registryFile: string,
      version = '2026.12.03.1',
      sha = SHA_A,
    ) => {
      const target = { runtimeRoot, registryFile, unitId: 'fixture-app', version, sha };
      const local = await inspectLocalSupersededVersion(target);
      const remote = await inspectRemoteSupersededVersion({
        config: host.config,
        ...target,
        ssh: host.executables.ssh,
      });
      expect(remote.status).toBe(local.status);
      return { local, remote };
    };

    /* 1. Failed preflight/migrate attempt with no registry entry -> failed-unserved. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(runtimeRoot, `${SHA_A}-1111.json`, sampleAttempt());
      /* Sibling log file is ignored by the strict .json filter. */
      await writeFile(
        path.join(runtimeRoot, 'state', 'runtime', 'attempts', `${SHA_A}-1111.log.jsonl`),
        'not json {{{',
      );
      expect((await inspectBoth(runtimeRoot, registryFile)).local).toEqual({
        status: 'failed-unserved',
      });
    }

    /* 2. Provisional unverified registry entry + prewarm rehearsed + failed auto -> failed-unserved. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await publishProductRelease({
        registryFile,
        release: sampleRelease('2026.12.03.1', SHA_A),
        artifact: sampleArtifact('app', SHA_A),
        provisional: true,
      });
      await writeAttemptFile(
        runtimeRoot,
        `${SHA_A}-0001.json`,
        sampleAttempt({
          attemptId: '44444444-4444-4444-8444-444444444444',
          command: 'prewarm',
          status: 'rehearsed',
          failureCount: 0,
          failureKind: null,
          failureDetail: null,
        }),
      );
      /* Before any failed deploy attempt, a lone prewarm rehearsed attempt is not-attempted. */
      expect((await inspectBoth(runtimeRoot, registryFile)).local).toEqual({
        status: 'not-attempted',
      });
      await writeAttemptFile(
        runtimeRoot,
        `${SHA_A}-0002.json`,
        sampleAttempt({ command: 'auto', status: 'failed', stage: 'migrate' }),
      );
      expect((await inspectBoth(runtimeRoot, registryFile)).local).toEqual({
        status: 'failed-unserved',
      });
    }

    /* 3. Multi-target registry: target A unverified, target B verified -> verified (never carried). */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      const release = sampleRelease('2026.12.03.1', SHA_A, ['target-a', 'target-b']);
      await publishProductRelease({
        registryFile,
        release,
        artifact: sampleArtifact('target-a', SHA_A, DIGEST_A),
        provisional: true,
      });
      await publishProductRelease({
        registryFile,
        release,
        artifact: sampleArtifact('target-b', SHA_A, DIGEST_B),
        provisional: true,
      });
      await sealProductReleaseTarget({
        registryFile,
        unitId: 'fixture-app',
        version: '2026.12.03.1',
        target: 'target-b',
      });
      await writeAttemptFile(runtimeRoot, `${SHA_A}-0001.json`, sampleAttempt());
      expect((await inspectBoth(runtimeRoot, registryFile)).local).toEqual({
        status: 'verified',
      });
    }

    /* 4. Lifecycle receipt present -> verified (even with unverified registry & failed retry). */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      const receiptsDir = path.join(runtimeRoot, 'state', 'runtime', 'receipts');
      await mkdir(receiptsDir, { recursive: true });
      await writeFile(
        path.join(receiptsDir, `${SHA_A}.json`),
        `${JSON.stringify(sampleReceipt(SHA_A))}\n`,
      );
      await writeAttemptFile(runtimeRoot, `${SHA_A}-0001.json`, sampleAttempt());
      expect((await inspectBoth(runtimeRoot, registryFile)).local).toEqual({
        status: 'verified',
      });
    }

    /* 5. Bootstrap verified attempt with no lifecycle receipt -> verified. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(
        runtimeRoot,
        `${SHA_A}-0001.json`,
        sampleAttempt({
          command: 'bootstrap',
          status: 'verified',
          failureCount: 0,
          failureKind: null,
          failureDetail: null,
        }),
      );
      expect((await inspectBoth(runtimeRoot, registryFile)).local).toEqual({
        status: 'verified',
      });
    }

    /* 6. Active control naming SHA (before first attempt write) -> running. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      const controlDir = path.join(runtimeRoot, 'state', 'runtime', 'control');
      await mkdir(controlDir, { recursive: true });
      await writeFile(
        path.join(controlDir, 'active.json'),
        `${JSON.stringify(
          ActiveReleaseControlSchema.parse({
            schemaVersion: 1,
            attemptId: '55555555-5555-4555-8555-555555555555',
            sha: SHA_A,
            command: 'auto',
            stage: 'preflight',
            pid: process.pid,
            transportRunId: null,
            invocationId: null,
            startedAt: NOW_ISO,
            updatedAt: NOW_ISO,
          }),
        )}\n`,
      );
      expect((await inspectBoth(runtimeRoot, registryFile)).local).toEqual({
        status: 'running',
      });
    }

    /* 7. Running attempt -> running. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(
        runtimeRoot,
        `${SHA_A}-0001.json`,
        sampleAttempt({ status: 'running', finishedAt: null }),
      );
      expect((await inspectBoth(runtimeRoot, registryFile)).local).toEqual({
        status: 'running',
      });
    }

    /* 8. Fail-closed unknown cases: abandoned, manual-required, runtimePublication published/unknown, missing/corrupt files. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(
        runtimeRoot,
        `${SHA_A}-0001.json`,
        sampleAttempt({ status: 'abandoned' }),
      );
      expect((await inspectBoth(runtimeRoot, registryFile)).local.status).toBe('unknown');
    }
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(
        runtimeRoot,
        `${SHA_A}-0001.json`,
        sampleAttempt({ recovery: 'manual-required' }),
      );
      expect((await inspectBoth(runtimeRoot, registryFile)).local.status).toBe('unknown');
    }
    /* recovery: 'unavailable' (initial release activated, verify failed, nothing to restore) -> unknown. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(
        runtimeRoot,
        `${SHA_A}-0001.json`,
        sampleAttempt({ recovery: 'unavailable' }),
      );
      expect((await inspectBoth(runtimeRoot, registryFile)).local.status).toBe('unknown');
    }
    const unsafePubStatuses: ('attempted' | 'published' | 'unknown')[] = [
      'attempted',
      'published',
      'unknown',
    ];
    for (const pubStatus of unsafePubStatuses) {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(
        runtimeRoot,
        `${SHA_A}-0001.json`,
        sampleAttempt({
          runtimePublication: {
            status: pubStatus,
            targetSha: SHA_A,
            observedSha: pubStatus === 'published' ? SHA_A : null,
            observedAt: pubStatus === 'published' ? NOW_ISO : null,
          },
        }),
      );
      expect((await inspectBoth(runtimeRoot, registryFile)).local.status).toBe('unknown');
    }
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await rm(registryFile);
      await writeAttemptFile(runtimeRoot, `${SHA_A}-0001.json`, sampleAttempt());
      expect((await inspectBoth(runtimeRoot, registryFile)).local.status).toBe('unknown');
    }
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(runtimeRoot, `${SHA_A}-0001.json`, sampleAttempt());
      await writeAttemptFile(runtimeRoot, `${SHA_A}-0002.json`, { corrupt: true });
      expect((await inspectBoth(runtimeRoot, registryFile)).local.status).toBe('unknown');
    }
    /* Truncated attempt carrying only the 7 summary fields must fail BOTH locally and remotely. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(runtimeRoot, `${SHA_A}-0001.json`, {
        schemaVersion: 2,
        sha: SHA_A,
        command: 'auto',
        status: 'failed',
        finishedAt: NOW_ISO,
        recovery: 'not-needed',
      });
      expect((await inspectBoth(runtimeRoot, registryFile)).local.status).toBe('unknown');
    }

    /* 9. Failed non-deploy commands (rollback/prewarm/verify) alone -> not-attempted. */
    const nonDeployCommands: ('prewarm' | 'rehearse' | 'verify')[] = [
      'prewarm',
      'rehearse',
      'verify',
    ];
    for (const command of nonDeployCommands) {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(
        runtimeRoot,
        `${SHA_A}-0001.json`,
        sampleAttempt({ command, status: 'failed' }),
      );
      expect((await inspectBoth(runtimeRoot, registryFile)).local).toEqual({
        status: 'not-attempted',
      });
    }

    /* 10. Registry SHA mismatch or foreign version holding SHA -> unknown. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await publishProductRelease({
        registryFile,
        release: sampleRelease('2026.12.03.1', SHA_B),
        artifact: sampleArtifact('app', SHA_B),
        provisional: true,
      });
      await writeAttemptFile(runtimeRoot, `${SHA_A}-0001.json`, sampleAttempt());
      expect((await inspectBoth(runtimeRoot, registryFile)).local.status).toBe('unknown');
    }

    /* 11. Registry exceeding STAGE_OUTPUT_MAX_BYTES (> 1 MiB) stays compact over SSH projection; actions stays unknown. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      const manyOutputs = (sha: string) =>
        Object.fromEntries(
          Array.from({ length: 40 }, (_, idx) => [
            `dist/chunk-${String(idx).padStart(2, '0')}.js`,
            { sha, digest: DIGEST_A },
          ]),
        );
      const publications = Array.from({ length: 240 }, (_, index) => {
        const version = `2026.11.01.${index + 1}`;
        const sha = index.toString(16).padStart(40, '0');
        return ProductPublicationSchema.parse({
          release: sampleRelease(version, sha),
          artifacts: [
            {
              target: 'app',
              platform: { os: 'linux', arch: 'x64', runtime: 'bun@1.4.5' },
              outputs: manyOutputs(sha),
            },
          ],
          publishedAt: NOW_ISO,
        });
      });
      const registryJson = `${JSON.stringify({ schema: 'product-release-registry/v1', publications })}\n`;
      expect(Buffer.byteLength(registryJson)).toBeGreaterThan(STAGE_OUTPUT_MAX_BYTES);
      await writeFile(registryFile, registryJson);
      await writeAttemptFile(runtimeRoot, `${SHA_A}-0001.json`, sampleAttempt());
      expect((await inspectBoth(runtimeRoot, registryFile)).remote).toEqual({
        status: 'failed-unserved',
      });
      const actionsState = await inspectSupersededProductVersion({
        config: host.config,
        mode: 'actions',
        unitId: 'fixture-app',
        version: '2026.12.03.1',
        sha: SHA_A,
      });
      expect(actionsState.status).toBe('unknown');
    }

    /* 12. Omitted project.runtimeRoot: local falls back fail-closed when unassigned; direct resolves via bindRemoteDeploymentRuntime. */
    {
      const { runtimeRoot, registryFile } = await freshLayout();
      await writeAttemptFile(runtimeRoot, `${SHA_A}-0001.json`, sampleAttempt());
      const omittedRootConfig = defineReleaseDeployConfig({
        ...host.config,
        project: {
          ...host.config.project,
          runtimeRoot: undefined,
          observation: {
            enabled: true,
            deploymentId: 'primary',
            environment: 'production',
          },
          productRelease: {
            registryFile,
            target: 'app',
            unit: {
              id: 'fixture-app',
              kind: 'application',
              manifest: 'package.json',
              tagPrefix: 'v',
              changelog: 'CHANGELOG.md',
              shippingPaths: ['src'],
              targets: ['app'],
              members: [],
              versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
            },
          },
        },
      });
      const localUnassigned = await inspectSupersededProductVersion({
        config: omittedRootConfig,
        mode: 'local',
        unitId: 'fixture-app',
        version: '2026.12.03.1',
        sha: SHA_A,
      });
      expect(localUnassigned.status).toBe('unknown');

      const appsBin = path.join(path.dirname(host.executables.ssh), 'apps');
      const rootAnswer = JSON.stringify({
        schema: 'deployment-root-read/v1',
        identity: {
          schemaVersion: 1,
          projectId: host.config.project.id,
          deploymentId: 'primary',
          environment: 'production',
        },
        runtimeRoot,
      });
      await writeFile(appsBin, `#!/usr/bin/env bash\necho '${rootAnswer}'\n`);
      await chmod(appsBin, 0o755);
      const remoteResolved = await inspectSupersededProductVersion({
        config: omittedRootConfig,
        mode: 'direct',
        unitId: 'fixture-app',
        version: '2026.12.03.1',
        sha: SHA_A,
        ssh: host.executables.ssh,
      });
      expect(remoteResolved).toEqual({ status: 'failed-unserved' });

      /* Negative control: remote apps deployment-root fails -> fail-closed unknown. */
      await writeFile(appsBin, '#!/usr/bin/env bash\nexit 1\n');
      await chmod(appsBin, 0o755);
      const remoteUnassigned = await inspectSupersededProductVersion({
        config: omittedRootConfig,
        mode: 'direct',
        unitId: 'fixture-app',
        version: '2026.12.03.1',
        sha: SHA_A,
        ssh: host.executables.ssh,
      });
      expect(remoteUnassigned.status).toBe('unknown');
      await rm(appsBin, { force: true });
    }
  }, 180_000);
});
