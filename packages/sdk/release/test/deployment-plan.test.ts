import { describe, expect, test } from 'bun:test';
import { mkdir, readlink, realpath, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { resolveDeploymentPlan } from '../src/deployment/plan.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
} from '../src/engine/command.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  pathExists,
} from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { reusableTreeDigest } from '../src/engine/stages/prepare-tree.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';
import {
  addControlPlaneOnlyChange,
  addUnknownRuntimePath,
  addUnrelatedPackageChange,
  createSuiteAdoptionFixture,
  replacePackageConflictWithLockConflict,
} from './suite-adoption-fixture.ts';

const tempRoot = temporaryRoots();

describe('public deployment plan', () => {
  test('tree digest frames adversarial NUL bytes separately from structure', async () => {
    const root = await tempRoot('devkit-reuse-digest-');
    const left = path.join(root, 'left');
    const right = path.join(root, 'right');
    await mkdir(left);
    await mkdir(right);
    await Bun.write(path.join(left, 'a'), Buffer.from('Y\0file\0b\xd988\0Z'));
    await Bun.write(path.join(right, 'a'), 'Y');
    await Bun.write(path.join(right, 'b'), 'Z');
    expect(await reusableTreeDigest(left)).not.toBe(await reusableTreeDigest(right));
  });

  test('separates verified suite adoption from explicit backend runtime impact', async () => {
    const fixture = await createSuiteAdoptionFixture({
      active: 'current',
      target: 'current',
    });
    const plan = await resolveDeploymentPlan({
      config: fixture.config,
      activeSha: fixture.activeSha,
      targetSha: fixture.targetSha,
      requestedComponents: ['backend'],
    });
    expect(plan?.kind).toBe('selective');
    expect(plan?.components).toEqual(['backend']);
    expect(plan?.builds).toEqual(['backend-build']);
    expect(plan?.processes).toEqual(['fixture-api']);
    expect(plan?.reusedOutputs).toEqual(['packages/frontend/.next']);
    expect(plan?.targetBindingStrategy).toBe('disruptive');
    expect(plan?.adoptionPaths).toContain('package.json');
    expect(plan?.adoptionPaths).toContain('bun.lock');
    expect(plan?.controlPlanePaths).toContain('scripts/release/project-config.ts');

    const packageConflictSha = await addUnrelatedPackageChange(fixture.publisherRoot);
    await expect(
      resolveDeploymentPlan({
        config: fixture.config,
        activeSha: fixture.activeSha,
        targetSha: packageConflictSha,
        requestedComponents: ['backend'],
      }),
    ).rejects.toThrow('unclassified-runtime-input');

    const lockConflictSha = await replacePackageConflictWithLockConflict(
      fixture.publisherRoot,
    );
    await expect(
      resolveDeploymentPlan({
        config: fixture.config,
        activeSha: fixture.activeSha,
        targetSha: lockConflictSha,
        requestedComponents: ['backend'],
      }),
    ).rejects.toThrow('unclassified-runtime-input');

    const unknownSha = await addUnknownRuntimePath(fixture.publisherRoot);
    await expect(
      resolveDeploymentPlan({
        config: fixture.config,
        activeSha: fixture.activeSha,
        targetSha: unknownSha,
        requestedComponents: ['backend'],
      }),
    ).rejects.toThrow('unclassified-runtime-input');
  });

  /**
   * A monorepo's lockfile is data, not a stage command's diagnostics: it grows past the fixed
   * budget the engine uses for that, and the plan must still read it. This is the shape a real
   * consumer hit — the read of `bun.lock` failed `host-command-output-budget-exceeded` and no
   * deploy could run at all.
   */
  test('reads a lockfile a monorepo grew past the stage output budget', async () => {
    const fixture = await createSuiteAdoptionFixture({
      active: 'current',
      target: 'current',
      lockPadding: 'x'.repeat(STAGE_OUTPUT_MAX_BYTES + 2_048),
    });
    expect(
      await Bun.file(path.join(fixture.publisherRoot, 'bun.lock')).size,
    ).toBeGreaterThan(STAGE_OUTPUT_MAX_BYTES);
    const plan = await resolveDeploymentPlan({
      config: fixture.config,
      activeSha: fixture.activeSha,
      targetSha: fixture.targetSha,
      requestedComponents: ['backend'],
    });
    expect(plan?.kind).toBe('selective');
    expect(plan?.adoptionPaths).toContain('bun.lock');
  }, 30_000);

  /**
   * The commit that used to publish without a single check.
   *
   * Control-plane paths are subtracted from runtime impact because they change
   * no serving byte, so a commit touching only them planned as a no-op — and a
   * no-op publishes the SHA and returns. It is the class of edit where a
   * mistake costs the most, because it changes not the product but the
   * machinery that judges the product. In practice such a change usually
   * arrives beside a lockfile and the plan comes out selective; that is luck,
   * not a mechanism.
   */
  test('a commit that changes only the release configuration is still verified', async () => {
    const fixture = await createSuiteAdoptionFixture();
    const controlPlaneSha = await addControlPlaneOnlyChange(fixture.publisherRoot);

    const plan = await resolveDeploymentPlan({
      config: fixture.config,
      activeSha: fixture.targetSha,
      targetSha: controlPlaneSha,
    });

    /* Escalated, not published: the gates run and every component is judged. */
    expect(plan?.kind).toBe('full');
    expect(plan?.gates).toContain('quality');
    expect(plan?.controlPlanePaths).toContain('scripts/release/project-config.ts');
  }, 240_000);

  test('derives selective and forced-full plans from the production SHA boundary', async () => {
    const fixture = await createReleaseFixture();
    await mkdir(path.join(fixture.publisherRoot, 'packages/backend'), {
      recursive: true,
    });
    await Bun.write(
      path.join(fixture.publisherRoot, 'packages/backend/index.ts'),
      'export {}\n',
    );
    await runStageCommand({
      command: 'git',
      args: ['add', 'packages/backend/index.ts'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'feat: backend change'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const targetSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const project = boundReleaseProject({
      ...fixture.project,
      processActivation: { targetBindingStrategy: 'zero-downtime' },
      processes: fixture.project.processes.map((process) => ({
        ...process,
        outputs: ['dist/backend'],
      })),
      componentCommands: {
        gates: {
          quality: {
            executable: 'bun',
            args: ['-e', "console.log('quality')"],
            phase: 'validate',
            dependsOn: [],
          },
          'backend-test': {
            executable: 'bun',
            args: ['-e', "console.log('backend')"],
            phase: 'validate',
            dependsOn: [],
          },
          'frontend-test': {
            executable: 'bun',
            args: ['-e', "console.log('frontend')"],
            phase: 'validate',
            dependsOn: [],
          },
        },
        builds: {
          'backend-build': {
            executable: 'bun',
            args: ['-e', "console.log('backend build')"],
          },
          'frontend-build': {
            executable: 'bun',
            args: ['-e', "console.log('frontend build')"],
          },
        },
      },
      probes: [
        {
          id: 'health',
          phase: 'post-activation',
          async verify() {},
        },
      ],
    });
    const config = defineReleaseDeployConfig({
      project,
      projectRoot: fixture.publisherRoot,
      artifactRoot: path.join(fixture.root, 'artifacts'),
      runnerEntrypoint: path.join(fixture.publisherRoot, 'runner.ts'),
      componentGraph: {
        schemaVersion: 2,
        ignoredPaths: ['docs/**'],
        universalGates: ['quality'],
        universalProbes: ['health'],
        databaseInputs: ['bun.lock'],
        components: [
          {
            id: 'backend',
            inputs: ['packages/backend/**'],
            gates: ['backend-test'],
            builds: ['backend-build'],
            outputs: ['dist/backend'],
            processes: ['fixture-api'],
          },
          {
            id: 'frontend',
            inputs: ['packages/frontend/**'],
            gates: ['frontend-test'],
            builds: ['frontend-build'],
            outputs: ['dist/frontend'],
            processes: [],
          },
        ],
      },
    });

    const selective = await resolveDeploymentPlan({
      config,
      activeSha: fixture.sha,
      targetSha,
    });
    expect(selective?.kind).toBe('selective');
    expect(selective?.components).toEqual(['backend']);
    expect(selective?.builds).toEqual(['backend-build']);
    expect(selective?.reusedOutputs).toEqual(['dist/frontend']);
    expect(selective?.targetBindingStrategy).toBe('zero-downtime');

    const full = await resolveDeploymentPlan({
      config,
      activeSha: fixture.sha,
      targetSha,
      forceFull: true,
    });
    expect(full?.kind).toBe('full');
    expect(full?.builds).toEqual(['backend-build', 'frontend-build']);
    expect(full?.reusedOutputs).toEqual([]);
    expect(full?.targetBindingStrategy).toBe('zero-downtime');

    await mkdir(path.join(fixture.publisherRoot, 'docs'), { recursive: true });
    await Bun.write(path.join(fixture.publisherRoot, 'docs/operator.md'), 'operator\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'docs/operator.md'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'docs: operator'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const docsSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const explicit = await resolveDeploymentPlan({
      config,
      activeSha: targetSha,
      targetSha: docsSha,
      requestedComponents: ['backend'],
    });
    expect(explicit?.kind).toBe('selective');
    expect(explicit?.components).toEqual(['backend']);
    expect(explicit?.reusedOutputs).toEqual(['dist/frontend']);

    await Bun.write(
      path.join(fixture.publisherRoot, 'release-tooling.ts'),
      'export {};\n',
    );
    await runStageCommand({
      command: 'git',
      args: ['add', 'release-tooling.ts'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'feat: unclassified release tooling'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const unknownSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    await expect(
      resolveDeploymentPlan({
        config,
        activeSha: docsSha,
        targetSha: unknownSha,
        requestedComponents: ['backend'],
      }),
    ).rejects.toThrow('unclassified-runtime-input');

    const explicitFull = await resolveDeploymentPlan({
      config,
      activeSha: docsSha,
      targetSha: unknownSha,
      forceFull: true,
    });
    expect(explicitFull?.kind).toBe('full');
  });

  test('reuses unchanged outputs and executes only selected build commands', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    await runRelease(fixture.options);
    const initialLayout = createReleaseLayout(fixture.options);
    const initialSha = await getActiveReleaseSha(initialLayout);
    if (!initialSha) throw new Error('Fixture did not activate its initial release');
    const initialRoot = path.join(initialLayout.releasesRoot, initialSha);
    await rm(path.join(initialRoot, 'build-output'));
    await mkdir(path.join(initialRoot, 'build-output'));
    await Bun.write(path.join(initialRoot, 'build-output/types.ts'), 'built');
    await symlink('types.ts', path.join(initialRoot, 'build-output/types-link.ts'));
    await Bun.write(path.join(initialRoot, 'file-output'), 'reused-file');
    await Bun.write(path.join(initialRoot, 'link-output'), 'reused-link-target');
    await Bun.write(path.join(fixture.publisherRoot, 'backend-change.ts'), 'export {}\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'backend-change.ts'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'feat: selective backend release'],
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
    const fixtureComponentCommands = fixture.project.componentCommands;
    if (!fixtureComponentCommands) {
      throw new Error('Fixture component commands are required');
    }
    const project = boundReleaseProject({
      ...fixture.project,
      processes: fixture.project.processes.map((process) => ({
        ...process,
        outputs: ['backend-output'],
      })),
      componentCommands: {
        gates: {
          ...fixtureComponentCommands.gates,
          'fixture-gate': {
            executable: 'bun',
            args: [
              '-e',
              "import { mkdir, symlink } from 'node:fs/promises'; await mkdir('build-output',{recursive:true}); await Bun.write('build-output/types.ts','gate-owned'); await Bun.write('file-output','gate-owned'); await symlink('gate-owned-target','link-output')",
            ],
            phase: 'validate',
            dependsOn: [],
          },
        },
        builds: {
          'backend-build': {
            executable: 'bun',
            args: ['-e', "await Bun.write('backend-output', 'backend')"],
          },
          'frontend-build': {
            executable: 'bun',
            args: ['-e', "await Bun.write('frontend-ran', 'unexpected')"],
          },
        },
      },
    });
    const plan = ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'selective',
      reason: 'backend-only fixture',
      changedPaths: ['backend-change.ts'],
      adoptionPaths: [],
      controlPlanePaths: [],
      components: ['backend'],
      gates: ['fixture-gate'],
      builds: ['backend-build'],
      outputs: ['backend-output'],
      reusedOutputs: ['build-output', 'file-output', 'link-output'],
      processes: ['fixture-api'],
      processOutputs: { 'fixture-api': ['backend-output'] },
      probes: [],
      databaseImpact: false,
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      sha: targetSha,
      project,
      plan,
    });
    await syncSource(options);
    await prepareRelease(options);
    const layout = createReleaseLayout(options);
    expect(
      await Bun.file(path.join(layout.releaseRoot, 'build-output/types-link.ts')).text(),
    ).toBe('built');
    expect(await Bun.file(path.join(layout.releaseRoot, 'file-output')).text()).toBe(
      'reused-file',
    );
    expect(await Bun.file(path.join(layout.releaseRoot, 'link-output')).text()).toBe(
      'reused-link-target',
    );
    expect(await Bun.file(path.join(layout.releaseRoot, 'backend-output')).text()).toBe(
      'backend',
    );
    expect(await pathExists(path.join(layout.releaseRoot, 'frontend-ran'))).toBeFalse();
  });

  test('rematerializes declared runtime state through deploy, rollback and redeploy', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 3 });
    await Bun.write(
      path.join(fixture.repositoryRoot, 'info/exclude'),
      'frontend-output\n',
    );
    const fixtureProcess = fixture.project.processes.at(0);
    if (!fixtureProcess) throw new Error('Fixture process is required');
    const runtimeStatePaths = [
      'frontend-output/cache/images',
      'frontend-output/session/data',
    ];
    const project = boundReleaseProject({
      ...fixture.project,
      processes: [
        {
          ...fixtureProcess,
          outputs: ['build-output', 'frontend-output'],
          runtimeStatePaths,
        },
      ],
      componentCommands: {
        gates: fixture.project.componentCommands?.gates ?? {},
        builds: {
          'backend-build': {
            executable: 'bun',
            args: ['-e', "await Bun.write('build-output','backend')"],
          },
          'frontend-build': {
            executable: 'bun',
            args: [
              '-e',
              "import { mkdir } from 'node:fs/promises'; await mkdir('frontend-output',{recursive:true});await Bun.write('frontend-output/static.txt','frontend')",
            ],
          },
        },
      },
      buildCaches: [],
    });
    const fullPlan = ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'full',
      reason: 'runtime-state full fixture',
      changedPaths: ['package.json'],
      adoptionPaths: [],
      controlPlanePaths: [],
      components: ['backend', 'frontend'],
      gates: [],
      builds: ['backend-build', 'frontend-build'],
      outputs: ['build-output', 'frontend-output'],
      reusedOutputs: [],
      processes: ['fixture-api'],
      processOutputs: {
        'fixture-api': ['build-output', 'frontend-output'],
      },
      probes: [],
      databaseImpact: false,
    });
    const initialOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      plan: fullPlan,
    });
    await runRelease(initialOptions);
    const initialLayout = createReleaseLayout(initialOptions);
    for (const runtimeStatePath of runtimeStatePaths) {
      await Bun.write(
        path.join(initialLayout.releaseRoot, runtimeStatePath, 'active-cache'),
        'old-generation',
      );
    }

    await Bun.write(path.join(fixture.publisherRoot, 'backend-change.ts'), 'export {}\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'backend-change.ts'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'backend selective change'],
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
    const selectivePlan = ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'selective',
      reason: 'backend-only runtime-state fixture',
      changedPaths: ['backend-change.ts'],
      adoptionPaths: [],
      controlPlanePaths: [],
      components: ['backend'],
      gates: [],
      builds: ['backend-build'],
      outputs: ['build-output'],
      reusedOutputs: ['frontend-output'],
      processes: ['fixture-api'],
      processOutputs: {
        'fixture-api': ['build-output', 'frontend-output'],
      },
      probes: [],
      databaseImpact: false,
    });
    const deployOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      sha: targetSha,
      expectedCurrent: fixture.sha,
      project,
      plan: selectivePlan,
    });
    const reusableOutput = path.join(initialLayout.releaseRoot, 'frontend-output');
    const undeclaredNeighbor = path.join(reusableOutput, 'undeclared-neighbor');
    await symlink(path.join(fixture.root, 'outside-runtime-state'), undeclaredNeighbor);
    await syncSource(deployOptions);
    await expect(prepareRelease(deployOptions)).rejects.toThrow(
      'Reusable output contains an absolute symlink',
    );
    await rm(undeclaredNeighbor);

    const substitutedLink = path.join(
      initialLayout.releaseRoot,
      runtimeStatePaths[0] ?? '',
    );
    const originalLink = await readlink(substitutedLink);
    const substitutedState = path.join(
      initialLayout.runtimeStateRoot,
      'frontend-output/substituted',
    );
    await mkdir(substitutedState, { recursive: true });
    await rm(substitutedLink);
    await symlink(
      path.relative(path.dirname(substitutedLink), substitutedState),
      substitutedLink,
    );
    await syncSource(deployOptions);
    await expect(prepareRelease(deployOptions)).rejects.toThrow(
      'Declared runtime state link target was substituted',
    );
    await rm(substitutedLink);
    await symlink(originalLink, substitutedLink);

    await runRelease(deployOptions);
    const targetLayout = createReleaseLayout(deployOptions);
    expect(await getActiveReleaseSha(targetLayout)).toBe(targetSha);
    expect(
      await Bun.file(
        path.join(targetLayout.releaseRoot, 'frontend-output/static.txt'),
      ).text(),
    ).toBe('frontend');
    for (const runtimeStatePath of runtimeStatePaths) {
      const targetLink = path.join(targetLayout.releaseRoot, runtimeStatePath);
      expect(await realpath(targetLink)).toBe(
        path.join(targetLayout.runtimeStateRoot, runtimeStatePath),
      );
      expect(await Bun.file(path.join(targetLink, 'active-cache')).exists()).toBeFalse();
      expect(await readlink(targetLink)).not.toContain(fixture.sha);
    }

    await runRelease(
      ReleaseOptionsSchema.parse({
        ...initialOptions,
        command: 'rollback',
        expectedCurrent: targetSha,
      }),
    );
    expect(await getActiveReleaseSha(initialLayout)).toBe(fixture.sha);
    await runRelease(deployOptions);
    expect(await getActiveReleaseSha(targetLayout)).toBe(targetSha);
    for (const runtimeStatePath of runtimeStatePaths) {
      expect(await realpath(path.join(targetLayout.releaseRoot, runtimeStatePath))).toBe(
        path.join(targetLayout.runtimeStateRoot, runtimeStatePath),
      );
    }
    /* Two real releases; the bound detects a hang, it does not measure speed. */
  }, 120_000);

  const collisionCases: Array<'file' | 'symlink'> = ['file', 'symlink'];
  for (const collision of collisionCases) {
    test(`refuses a pre-gate ${collision} at a reusable output`, async () => {
      const fixture = await createReleaseFixture({ retainedReleases: 2 });
      await runRelease(fixture.options);
      await Bun.write(
        path.join(fixture.publisherRoot, 'backend-change.ts'),
        'export {}\n',
      );
      if (collision === 'file') {
        await Bun.write(path.join(fixture.publisherRoot, 'build-output'), 'unauthorized');
      } else {
        await symlink('outside', path.join(fixture.publisherRoot, 'build-output'));
      }
      await runStageCommand({
        command: 'git',
        args: ['add', '-f', 'backend-change.ts', 'build-output'],
        cwd: fixture.publisherRoot,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
      await runStageCommand({
        command: 'git',
        args: ['commit', '-m', `collision ${collision}`],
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
      const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
      const project = fixture.project;
      const plan = ComponentReleasePlanSchema.parse({
        schemaVersion: 5,
        kind: 'selective',
        reason: 'collision fixture',
        changedPaths: ['backend-change.ts'],
        adoptionPaths: [],
        controlPlanePaths: [],
        components: ['backend'],
        gates: [],
        builds: [],
        outputs: [],
        reusedOutputs: ['build-output'],
        processes: [],
        processOutputs: { 'fixture-api': ['build-output'] },
        probes: [],
        databaseImpact: false,
      });
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'rehearse',
        sha,
        project,
        plan,
      });
      await syncSource(options);
      await expect(prepareRelease(options)).rejects.toThrow(
        'Reusable component output already exists: build-output',
      );
    });
  }

  test('refuses a reused tree whose contained symlink chains outside its release root', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    await runRelease(fixture.options);
    const layout = createReleaseLayout(fixture.options);
    const activeSha = await getActiveReleaseSha(layout);
    if (!activeSha) throw new Error('Fixture did not activate its initial release');
    const reusableOutput = path.join(layout.releasesRoot, activeSha, 'build-output');
    await rm(reusableOutput);
    await mkdir(reusableOutput);
    await Bun.write(path.join(reusableOutput, 'built.txt'), 'built');
    await symlink('../bridge', path.join(reusableOutput, 'escape'));
    const outsideRelease = path.join(fixture.root, 'outside-release');
    await Bun.write(outsideRelease, 'outside');
    await symlink(outsideRelease, path.join(path.dirname(reusableOutput), 'bridge'));
    await Bun.write(path.join(fixture.publisherRoot, 'backend-change.ts'), 'export {}\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'backend-change.ts'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'source symlink boundary'],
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
    const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const plan = ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'selective',
      reason: 'symlink boundary fixture',
      changedPaths: ['backend-change.ts'],
      adoptionPaths: [],
      controlPlanePaths: [],
      components: ['backend'],
      gates: [],
      builds: [],
      outputs: [],
      reusedOutputs: ['build-output'],
      processes: [],
      processOutputs: { 'fixture-api': ['build-output'] },
      probes: [],
      databaseImpact: false,
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      sha,
      plan,
    });
    await syncSource(options);
    await expect(prepareRelease(options)).rejects.toThrow(
      'Reusable output symlink chain escapes its release root',
    );
  });
});
