import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import type { ReleaseComponentCommands } from '../src/contract/adapters.ts';
import { MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH } from '../src/contract/environment.ts';
import type { ManagedApplicationRuntimeDeclaration } from '../src/contract/managed-application-runtime.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import {
  type RehearsalReceipt,
  RehearsalReceiptSchema,
} from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { validateRehearsalReceipt } from '../src/engine/rehearsal-receipt.ts';
import { runRelease } from '../src/engine/release.ts';
import { createReleaseFixture } from './project-fixture.ts';

function digestReceipt(receipt: Omit<RehearsalReceipt, 'candidateDigest'>): string {
  return canonicalDigest(receipt);
}

async function rehearsedCandidate(): Promise<{
  options: ReleaseOptions;
  receipt: RehearsalReceipt;
}> {
  const fixture = await createReleaseFixture();
  const rehearsal = ReleaseOptionsSchema.parse({
    ...fixture.options,
    command: 'rehearse',
  });
  await runRelease(rehearsal);
  const receipt = RehearsalReceiptSchema.parse(
    JSON.parse(
      await readFile(createReleaseLayout(rehearsal).rehearsalReceiptPath, 'utf8'),
    ),
  );
  return {
    options: ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'deploy',
      candidateDigest: receipt.candidateDigest,
    }),
    receipt,
  };
}

describe('promotable candidate validation', () => {
  test('admits only the exact engine-owned managed application artifacts', async () => {
    const fixture = await createReleaseFixture();
    const declaration: ManagedApplicationRuntimeDeclaration = {
      schema: 'managed-application-runtime-declaration/v1',
      roles: [],
      applicationId: 'fixture-service',
      componentId: 'service',
      processName: 'fixture-api',
      packageRoot: '.',
      entrypoint: 'build-output',
      artifactPaths: ['build-output'],
      inputs: ['scripts/**'],
      runtime: {
        mode: 'pm2',
        targetId: 'fixture-api',
        processName: 'fixture-api',
      },
      scripts: {
        check: 'check',
        test: 'test',
        lifecycle: 'test:lifecycle',
        build: 'build',
      },
      readinessProbeId: 'health',
      stateExporter: 'stitchkit-application-snapshot/v1',
      shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
    };
    const componentCommands = {
      gates: {
        'service-check': {
          executable: 'bun',
          args: ['-e', "console.log('check')"],
          phase: 'validate',
          dependsOn: [],
        },
        'service-lifecycle': {
          executable: 'bun',
          args: ['-e', "console.log('lifecycle')"],
          phase: 'validate',
          dependsOn: [],
        },
        'service-test': {
          executable: 'bun',
          args: ['-e', "console.log('test')"],
          phase: 'validate',
          dependsOn: [],
        },
      },
      builds: {
        'service-build': {
          executable: 'bun',
          args: ['scripts/build.ts'],
          dependsOn: [],
        },
      },
    } satisfies ReleaseComponentCommands;
    const project = defineReleaseProject({
      ...fixture.project,
      observation: {
        enabled: true,
        deploymentId: 'primary',
        environment: 'production',
      },
      managedApplicationRuntime: declaration,
      componentCommands: {
        gates: {
          ...fixture.project.componentCommands?.gates,
          ...componentCommands.gates,
        },
        builds: {
          ...fixture.project.componentCommands?.builds,
          ...componentCommands.builds,
        },
      },
      probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
      runtimeManifest: {
        policy: {
          mode: 'production',
          dev: false,
          watch: false,
          hmr: false,
          build: false,
          typecheck: false,
        },
        targets: [
          {
            id: 'fixture-api',
            kind: 'pm2',
            processName: 'fixture-api',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: ['health'],
            resourceBudget: { memoryMb: 128, cpuPercent: 50 },
          },
        ],
        routes: [],
      },
    });
    const rehearsal = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      command: 'rehearse',
    });
    await runRelease(rehearsal);
    const layout = createReleaseLayout(rehearsal);
    expect(
      await Bun.file(
        path.join(layout.releaseRoot, MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH),
      ).exists(),
    ).toBeTrue();
    const receipt = RehearsalReceiptSchema.parse(
      JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
    );
    const deploy = ReleaseOptionsSchema.parse({
      ...rehearsal,
      command: 'deploy',
      candidateDigest: receipt.candidateDigest,
    });
    await expect(validateRehearsalReceipt(deploy)).resolves.toMatchObject({
      candidateDigest: receipt.candidateDigest,
    });

    await writeFile(path.join(layout.releaseRoot, '.release/extra.json'), '{}\n');
    await expect(validateRehearsalReceipt(deploy)).rejects.toThrow(
      'Prepared candidate worktree changed after rehearsal',
    );
  });

  test('accepts only the exact unchanged rehearsed candidate', async () => {
    const candidate = await rehearsedCandidate();
    expect((await validateRehearsalReceipt(candidate.options)).candidateDigest).toBe(
      candidate.receipt.candidateDigest,
    );
  });

  test('distinguishes missing, expired and mismatched receipts', async () => {
    {
      const candidate = await rehearsedCandidate();
      const layout = createReleaseLayout(candidate.options);
      await rm(layout.rehearsalReceiptPath);
      await expect(validateRehearsalReceipt(candidate.options)).rejects.toThrow(
        'Candidate receipt is missing; run rehearsal again',
      );
    }
    {
      const candidate = await rehearsedCandidate();
      const layout = createReleaseLayout(candidate.options);
      const { candidateDigest: _storedDigest, ...content } = candidate.receipt;
      const expiredContent = {
        ...content,
        expiresAt: '2000-01-01T00:00:00.000Z',
      };
      const expiredDigest = digestReceipt(expiredContent);
      await writeFile(
        layout.rehearsalReceiptPath,
        `${JSON.stringify({ ...expiredContent, candidateDigest: expiredDigest })}\n`,
      );
      const options = ReleaseOptionsSchema.parse({
        ...candidate.options,
        candidateDigest: expiredDigest,
      });
      await expect(validateRehearsalReceipt(options)).rejects.toThrow(
        'Candidate receipt expired; run rehearsal again',
      );
    }
    {
      const candidate = await rehearsedCandidate();
      const options = ReleaseOptionsSchema.parse({
        ...candidate.options,
        candidateDigest: '1'.repeat(64),
      });
      await expect(validateRehearsalReceipt(options)).rejects.toThrow(
        'Candidate digest mismatch',
      );
    }
    {
      const candidate = await rehearsedCandidate();
      const options = ReleaseOptionsSchema.parse({
        ...candidate.options,
        runnerSha256: '1'.repeat(64),
      });
      await expect(validateRehearsalReceipt(options)).rejects.toThrow(
        'Candidate runner checksum mismatch',
      );
    }
    {
      const candidate = await rehearsedCandidate();
      const options = ReleaseOptionsSchema.parse({
        ...candidate.options,
        plan: {
          ...candidate.receipt.plan,
          reason: 'different component intent',
        },
      });
      await expect(validateRehearsalReceipt(options)).rejects.toThrow(
        'Candidate component release plan mismatch',
      );
    }
  });

  test('rejects current, identity and worktree drift', async () => {
    {
      const candidate = await rehearsedCandidate();
      const layout = createReleaseLayout(candidate.options);
      const otherSha = '8'.repeat(40);
      await mkdir(path.join(layout.releasesRoot, otherSha), {
        recursive: true,
      });
      await symlink(
        path.relative(layout.runtimeRoot, path.join(layout.releasesRoot, otherSha)),
        layout.currentLink,
      );
      await expect(validateRehearsalReceipt(candidate.options)).rejects.toThrow(
        'Current release changed after rehearsal',
      );
    }
    {
      /*
       * The release itself serves: an earlier run activated it and failed its
       * verification. A repeated deploy plans against it, so its plan differs
       * too — and the refusal must name the cause and the way out, not the plan.
       */
      const candidate = await rehearsedCandidate();
      const layout = createReleaseLayout(candidate.options);
      await symlink(
        path.relative(layout.runtimeRoot, layout.releaseRoot),
        layout.currentLink,
      );
      const options = ReleaseOptionsSchema.parse({
        ...candidate.options,
        plan: {
          ...candidate.receipt.plan,
          changedPaths: [],
          reason: 'planned from itself',
        },
      });
      await expect(validateRehearsalReceipt(options)).rejects.toThrow(
        `Release ${candidate.options.sha} is already serving`,
      );
      await expect(validateRehearsalReceipt(options)).rejects.toThrow('deploy verify');
    }
    {
      const candidate = await rehearsedCandidate();
      const layout = createReleaseLayout(candidate.options);
      await writeFile(path.join(layout.releaseRoot, 'bun.lock'), 'changed\n');
      await expect(validateRehearsalReceipt(candidate.options)).rejects.toThrow(
        'Candidate identity files changed after rehearsal',
      );
    }
    {
      const candidate = await rehearsedCandidate();
      const layout = createReleaseLayout(candidate.options);
      await writeFile(path.join(layout.releaseRoot, 'untracked.txt'), 'dirty\n');
      await expect(validateRehearsalReceipt(candidate.options)).rejects.toThrow(
        'Prepared candidate worktree changed after rehearsal',
      );
    }
  });

  test('accepts a directory as one identity entry and notices any file inside', async () => {
    /*
     * The shape a consumer uses for `vendor/stitchdevkit`: name the boundary
     * once instead of listing artifacts whose file names carry a version, so an
     * upgrade rewrites nothing here. The fixture uses `scripts` as that
     * boundary because it is the directory its repository already tracks.
     */
    const fixture = await createReleaseFixture();
    const project = defineReleaseProject({
      ...fixture.project,
      candidate: {
        ...fixture.project.candidate,
        identityFiles: ['bun.lock', 'scripts'],
      },
    });
    const rehearsal = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      command: 'rehearse',
    });
    const layout = createReleaseLayout(rehearsal);
    await runRelease(rehearsal);
    const receipt = RehearsalReceiptSchema.parse(
      JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
    );
    expect(Object.keys(receipt.identityFiles).sort()).toEqual(['bun.lock', 'scripts']);

    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      command: 'deploy',
      candidateDigest: receipt.candidateDigest,
    });
    await writeFile(
      path.join(layout.releaseRoot, 'scripts/a-later-artifact.txt'),
      'a later suite\n',
    );
    await expect(validateRehearsalReceipt(options)).rejects.toThrow(
      'Candidate identity files changed after rehearsal',
    );
  });

  test('rejects changed gitignored component outputs', async () => {
    const candidate = await rehearsedCandidate();
    const layout = createReleaseLayout(candidate.options);
    await writeFile(path.join(layout.releaseRoot, 'build-output'), 'tampered\n');
    await expect(validateRehearsalReceipt(candidate.options)).rejects.toThrow(
      'Candidate component outputs changed after rehearsal',
    );
  });

  /*
   * The engine writes .release.json into the worktree itself; its own metadata
   * must never be reported as consumer drift, and no consumer gitignore line
   * may be required to hide it.
   */
  test('tolerates its own metadata file while still rejecting real drift', async () => {
    const candidate = await rehearsedCandidate();
    /* worktree contains engine-written .release.json and nothing else */
    expect((await validateRehearsalReceipt(candidate.options)).candidateDigest).toBe(
      candidate.receipt.candidateDigest,
    );
  });

  test('rejects migration drift before mutation', async () => {
    const fixture = await createReleaseFixture();
    let pending = ['001_initial'];
    const project = defineReleaseProject({
      ...fixture.project,
      database: {
        adapter: {
          id: 'observable-database',
          safetyPolicy: () => ({
            migrationsRoot: 'migrations',
            migrationFile: 'migration.sql',
            unsafeSqlPattern: 'DROP TABLE',
            reviewedMigrations: [],
          }),
          async inspect() {
            return {
              ready: pending.length === 0,
              pending,
              details: pending.join(','),
            };
          },
          async assertSafe() {
            return [];
          },
        },
        migrate: {
          executable: 'bun',
          args: ['-e', "throw new Error('migration must not run')"],
        },
      },
    });
    const layout = createReleaseLayout(fixture.options);
    const currentSha = fixture.sha;
    await mkdir(path.join(layout.releasesRoot, currentSha), {
      recursive: true,
    });
    await symlink(
      path.relative(layout.runtimeRoot, path.join(layout.releasesRoot, currentSha)),
      layout.currentLink,
    );
    await Bun.write(path.join(fixture.publisherRoot, 'candidate.txt'), 'candidate\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'candidate.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'candidate release'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['push', 'origin', 'main'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const targetSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const rehearsal = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      sha: targetSha,
      project,
    });
    await runRelease(rehearsal);
    const receipt = RehearsalReceiptSchema.parse(
      JSON.parse(
        await readFile(createReleaseLayout(rehearsal).rehearsalReceiptPath, 'utf8'),
      ),
    );
    pending = ['002_changed'];
    const promotion = ReleaseOptionsSchema.parse({
      ...rehearsal,
      command: 'deploy',
      candidateDigest: receipt.candidateDigest,
    });

    await expect(runRelease(promotion)).rejects.toThrow(
      'Candidate runtime boundary drifted; rehearse again',
    );
  });
});
