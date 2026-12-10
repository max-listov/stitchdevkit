import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { prepareDeploymentCandidate } from '../src/deployment/candidate.ts';
import {
  ComponentGraphSchema,
  planComponentRelease,
} from '../src/plan/component-plan.ts';
import { prepareProductReleaseVersion } from '../src/product/product-version-preparation.ts';
import { attestGate, declareGate } from './fixtures/attested-gate.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';
import {
  admitEverySource,
  calendarUnit,
  change,
  createNamingRepository,
  now,
} from './release-naming-test-helpers.ts';

const tempRoot = temporaryRoots();

describe('check-only selective release with empty components', () => {
  test('prepareProductReleaseVersion tags, re-reads, bumps and preserves component notes for components: []', async () => {
    const { root } = await createNamingRepository(tempRoot);

    /* 1. Initial tag with invocationComponents: [] writes product-candidate-composition/v1 with components: []. */
    const initial = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      invocationComponents: [],
      admitNaming: admitEverySource,
    });
    expect(initial.status).toBe('tagged');
    const initialTagMessage = await git(
      root,
      'for-each-ref',
      '--format=%(contents)',
      `refs/tags/${initial.tag}`,
    );
    expect(JSON.parse(initialTagMessage)).toEqual({
      schema: 'product-candidate-composition/v1',
      unitId: calendarUnit.id,
      version: initial.version,
      components: [],
    });

    /* 2. Repeat on same commit is idempotent and reads back components: [] when readPreparedComponents is true. */
    const repeated = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      invocationComponents: [],
      readPreparedComponents: true,
      admitNaming: admitEverySource,
    });
    expect(repeated).toMatchObject({
      status: 'current',
      version: initial.version,
      tag: initial.tag,
      sha: initial.sha,
      components: [],
    });

    /* 3. Unchanged delivery with empty components vs deployable component is distinct (never conflated with full). */
    const fullCheck = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      invocationComponents: ['api'],
      admitNaming: admitEverySource,
    });
    expect(fullCheck.status).toBe('bumped');

    /* 4. Re-composing unchanged delivery as check-only (components: []) uses clean check-only stub, not "Publish selected components: .". */
    const recomposedCheckOnly = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      invocationComponents: [],
      admitNaming: admitEverySource,
    });
    expect(recomposedCheckOnly.status).toBe('bumped');
    const afterStubChangelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    expect(afterStubChangelog).toContain(
      'Verify check-only release (no deployable components selected).',
    );
    expect(afterStubChangelog).not.toContain('Publish selected components: .');

    /* 5. Changed check-only commit with Keep a Changelog ### Fixed + component ### api promotes preamble & ### Fixed while keeping ### api in Unreleased. */
    await change(
      root,
      'src/check-only.ts',
      'export const checkOnly = 1;\n',
      'Check-only update',
    );
    await change(
      root,
      'CHANGELOG.md',
      [
        '# Changelog',
        '',
        '## Unreleased',
        '',
        'Tighten CLI check-only validation rules.',
        '',
        '### Fixed',
        '',
        '- Tighten CLI validation rules without restarting services.',
        '',
        '### api',
        '',
        '- Pending API change not shipped in this check-only release.',
        '',
        afterStubChangelog.replace(/^# Changelog\r?\n\r?\n/, ''),
      ].join('\n'),
      'Document check-only release',
    );
    const bumped = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      invocationComponents: [],
      admitNaming: admitEverySource,
    });
    expect(bumped.status).toBe('bumped');
    const updatedChangelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    expect(updatedChangelog).toContain('Tighten CLI check-only validation rules.');
    expect(updatedChangelog).toContain('### Fixed');
    expect(updatedChangelog).toContain(
      '## Unreleased\n\n### api\n\n- Pending API change not shipped in this check-only release.',
    );

    /* 6. Negative control: changed delivery with ONLY ### api notes and no preamble fails with check-only guidance (never "Components without notes: ."). */
    await change(
      root,
      'src/check-only.ts',
      'export const checkOnly = 2;\n',
      'Second check-only update',
    );
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: calendarUnit,
        now,
        invocationComponents: [],
        admitNaming: admitEverySource,
      }),
    ).rejects.toThrow(/Check-only release notes belong in the shared preamble/);

    /* 7. Negative control: invalid component IDs are still rejected by CandidateCompositionSchema. */
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: calendarUnit,
        now,
        invocationComponents: ['INVALID COMPONENT'],
        admitNaming: admitEverySource,
      }),
    ).rejects.toThrow();
  });

  test('prepareDeploymentCandidate passes solo check-only selective commit with plan.components = []', async () => {
    const root = await tempRoot('check-only-candidate-');
    const runtimeRoot = await tempRoot('check-only-runtime-');
    await git(root, 'init', '--quiet', '-b', 'main');
    await git(root, 'config', 'user.email', 'release@example.invalid');
    await git(root, 'config', 'user.name', 'Release');
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await mkdir(path.join(root, 'packages/cli'), { recursive: true });
    await mkdir(path.join(root, 'services/api'), { recursive: true });
    await writeFile(path.join(root, 'scripts/runner.ts'), "console.log('ok');\n");
    await writeFile(path.join(root, 'bun.lock'), 'lock\n');
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'sample-app',
          version: '2026.12.05.1',
          packageManager: `bun@${Bun.version}`,
          release: { kind: 'patch', audience: [], migration: '' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## 2026.12.05.1 — 2026-12-05\n\nInitial production release.\n\n- Initial release.\n',
    );
    await writeFile(path.join(root, 'services/api/index.ts'), 'export const api = 1;\n');
    await writeFile(path.join(root, 'packages/cli/index.ts'), 'export const cli = 1;\n');
    await declareGate(root);
    await git(root, 'add', '--all');
    await git(root, 'commit', '--quiet', '-m', 'Initial commit');
    const baseSha = await git(root, 'rev-parse', 'HEAD');

    /* Solo check-only commit touching only packages/cli/. */
    await writeFile(path.join(root, 'packages/cli/index.ts'), 'export const cli = 2;\n');
    await git(root, 'add', 'packages/cli/index.ts');
    await git(root, 'commit', '--quiet', '-m', 'Update check-only cli');
    const headSha = await git(root, 'rev-parse', 'HEAD');
    await attestGate(root);

    const componentGraph = ComponentGraphSchema.parse({
      schemaVersion: 2,
      universalGates: ['check'],
      universalProbes: ['local-readiness'],
      components: [
        {
          id: 'api',
          inputs: ['services/api/**'],
          gates: ['check'],
          outputs: ['services/api/dist'],
          processes: ['example-api'],
          probes: ['local-readiness'],
        },
        {
          id: 'repo-checks',
          inputs: ['packages/cli/**'],
          gates: ['check'],
          outputs: [],
          processes: [],
          probes: [],
        },
      ],
    });

    const firstProbe = portableProject.probes[0];
    const firstProcess = portableProject.processes[0];
    if (!firstProbe || !firstProcess) {
      throw new Error(
        'portableProject fixture must define at least one probe and process',
      );
    }
    const gateDefinitions: Parameters<typeof planComponentRelease>[0]['gateDefinitions'] =
      {
        check: {
          execution: 'source',
          phase: 'validate',
          dependsOn: [],
        },
      };
    const plan = planComponentRelease({
      graph: componentGraph,
      gateDefinitions,
      probeDefinitions: [firstProbe],
      changedPaths: ['packages/cli/index.ts'],
    });
    expect(plan.kind).toBe('selective');
    expect(plan.components).toEqual([]);
    expect(plan.processes).toEqual([]);

    const project = boundReleaseProject({
      ...portableProject,
      id: 'sample-app',
      branch: 'main',
      runtimeRoot,
      database: undefined,
      componentCommands: {
        gates: {
          check: {
            execution: 'source',
            phase: 'validate',
            dependsOn: [],
            executable: 'bun',
            args: ['run', 'check'],
          },
        },
        builds: {},
      },
      buildMode: 'portable-artifact',
      buildSite: 'producer',
      productRelease: {
        registryFile: path.join(runtimeRoot, 'runtime/product-release-registry.json'),
        target: 'production',
        unit: {
          id: 'sample-app',
          kind: 'application',
          manifest: 'package.json',
          changelog: 'CHANGELOG.md',
          tagPrefix: 'v',
          members: [],
          shippingPaths: ['services/**', 'packages/**'],
          targets: ['production'],
          versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
        },
      },
      processes: [firstProcess],
      probes: [firstProbe],
    });
    /* Seed serving lineage at baseSha via current symlink so resolveRequestedPlan derives a selective diff against baseSha. */
    const activeReleaseDir = path.join(runtimeRoot, 'releases', baseSha);
    await mkdir(activeReleaseDir, { recursive: true });
    await symlink(activeReleaseDir, path.join(runtimeRoot, 'current'));
    const config = defineReleaseDeployConfig({
      project,
      projectRoot: root,
      artifactRoot: path.join(root, '.release-artifacts'),
      runnerEntrypoint: path.join(root, 'scripts/runner.ts'),
      componentGraph,
    });

    const prepared = await prepareDeploymentCandidate(config, {
      mode: 'local',
      forceFull: false,
      dirty: false,
    });
    expect(prepared.status).toBe('tagged');
    expect(prepared.sha).toBe(headSha);
    expect(prepared.components).toEqual([]);

    const repeated = await prepareDeploymentCandidate(config, {
      mode: 'local',
      forceFull: false,
      dirty: false,
    });
    expect(repeated).toMatchObject({
      status: 'current',
      sha: headSha,
      components: [],
    });
  });
});
