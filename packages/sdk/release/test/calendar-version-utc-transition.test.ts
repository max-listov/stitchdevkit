import { describe, expect, test } from 'bun:test';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { computeArtifactIdentity } from '../src/artifact/hermetic-artifact.ts';
import { buildDataFingerprints, pinBuildDataSnapshot } from '../src/build/build-data.ts';
import { importDeploymentPlacement } from '../src/deployment/adoption.ts';
import { DeploymentInstallResultSchema } from '../src/deployment/install-contract.ts';
import { selectInstallPublication } from '../src/deployment/install-publication.ts';
import { nodePolicyDirectory } from '../src/deployment/node-facts.ts';
import { assertServedPortsAdoptable } from '../src/deployment/placement-binding.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { assignDeploymentRoot } from '../src/deployment/roots.ts';
import { hashOutputTrees } from '../src/engine/candidate.ts';
import { packReleaseArtifact } from '../src/engine/release-artifact.ts';
import { assignNodeIdentity } from '../src/host-apps/node-identity.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { NODE_PROFILE_FILE } from '../src/node/policy/node-profile-contract.ts';
import { inspectProductRelease } from '../src/product/product-release-preflight.ts';
import {
  initializeProductReleaseRegistry,
  publishProductRelease,
} from '../src/product/product-release-registry.ts';
import {
  DEFAULT_CALENDAR_VERSION_TIME_ZONE,
  ProductVersionStrategySchema,
  planCalendarVersion,
} from '../src/product/product-version.ts';
import { ReleaseUnitSchema } from '../src/release/unit-contract.ts';
import { staticSiteFixture, staticSitePlan } from './fixtures/static-site.ts';
import { executedGatesFor } from './project-fixture.ts';

describe('calendar version UTC default', () => {
  test('ProductVersionStrategySchema defaults timeZone to UTC when omitted', () => {
    expect(DEFAULT_CALENDAR_VERSION_TIME_ZONE).toBe('UTC');
    expect(ProductVersionStrategySchema.parse({ kind: 'calendar' })).toEqual({
      kind: 'calendar',
      timeZone: 'UTC',
    });
    const unit = ReleaseUnitSchema.parse({
      id: 'app',
      kind: 'application',
      manifest: 'package.json',
      changelog: 'CHANGELOG.md',
      tagPrefix: 'v',
      shippingPaths: ['src'],
      targets: ['linux-x64'],
      members: [],
      zeroMajorBreaking: 'minor',
      versionStrategy: { kind: 'calendar' },
    });
    expect(unit.versionStrategy).toEqual({ kind: 'calendar', timeZone: 'UTC' });
  });

  test('planCalendarVersion defaults to UTC across the local-midnight window and still honors an explicit timeZone control', () => {
    /*
     * 2026-12-05 02:00 +04:00 is 2026-12-04 22:00 UTC (still Dec 4 in UTC, already Dec 5 in
     * Asia/Yerevan). 2026-12-05 04:00 +04:00 is 2026-12-05 00:00 UTC (Dec 5 in both).
     */
    const beforeUtcMidnight = new Date('2026-12-05T02:00:00+04:00');
    const atUtcMidnight = new Date('2026-12-05T04:00:00+04:00');

    expect(
      planCalendarVersion({
        instant: beforeUtcMidnight,
        existingVersions: ['2026.12.04.1'],
      }),
    ).toBe('2026.12.04.2');

    expect(
      planCalendarVersion({
        instant: atUtcMidnight,
        existingVersions: ['2026.12.04.2'],
      }),
    ).toBe('2026.12.05.1');

    expect(
      planCalendarVersion({
        timeZone: 'UTC',
        instant: beforeUtcMidnight,
        existingVersions: ['2026.12.04.1'],
      }),
    ).toBe('2026.12.04.2');

    /* Negative/contrast control: explicit Asia/Yerevan already dates 02:00 +04:00 as Dec 5. */
    expect(
      planCalendarVersion({
        timeZone: 'Asia/Yerevan',
        instant: beforeUtcMidnight,
        existingVersions: ['2026.12.04.1'],
      }),
    ).toBe('2026.12.05.1');

    expect(() =>
      planCalendarVersion({
        timeZone: 'Nowhere/Invalid_Zone',
        instant: atUtcMidnight,
        existingVersions: [],
      }),
    ).toThrow('calendar version timeZone must be a valid IANA time zone');
  });
});

describe('deployment install across calendar timeZone migration', () => {
  test('installs a historical Asia/Bangkok publication when the declaration switches to UTC, while refusing another unit.id, other unit drift, or a conflicting port', async () => {
    const { fixture, project } = await staticSiteFixture();
    const { publisherRoot, root } = fixture;
    const nodeId = 'clean-node';
    const target = 'receiver';
    const deployment = {
      schemaVersion: 1,
      projectId: 'fixture',
      deploymentId: 'primary',
      environment: 'production',
    } satisfies Parameters<typeof assignDeploymentRoot>[0]['identity'];

    const baseUnit = {
      id: 'fixture',
      kind: 'application',
      manifest: 'package.json',
      changelog: 'CHANGELOG.md',
      tagPrefix: 'v',
      shippingPaths: ['scripts', 'bun.lock'],
      targets: [target, 'other'],
      members: [],
      zeroMajorBreaking: 'minor',
    };

    const regionalUnit = ReleaseUnitSchema.parse({
      ...baseUnit,
      versionStrategy: { kind: 'calendar', timeZone: 'Asia/Bangkok' },
    });
    const utcUnit = ReleaseUnitSchema.parse({
      ...baseUnit,
      versionStrategy: { kind: 'calendar' },
    });
    expect(utcUnit.versionStrategy).toEqual({ kind: 'calendar', timeZone: 'UTC' });

    const artifactStore = path.join(root, 'published-artifacts');
    const nodeRoot = path.join(root, 'node');
    const { profileFile, stateRoot } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId,
      environment: 'production',
      stateRoot,
    });
    await mkdir(path.dirname(profileFile), { recursive: true });
    await Bun.write(profileFile, JSON.stringify(profile));
    await assignNodeIdentity({ stateRoot, requestedNodeId: nodeId, version: '0.1.0' });
    const assigned = await assignDeploymentRoot({
      stateRoot,
      identity: deployment,
      issuedBase: path.join(root, 'assigned-deployments'),
    });
    if (assigned.status !== 'assigned') throw new Error('fixture root unavailable');
    /*
     * The install runs on the node, and the node answers where the deployment's repository and
     * registry are: under the root it registered, by the profile the node holds.
     */
    await writeFile(
      path.join(nodePolicyDirectory(nodeRoot), NODE_PROFILE_FILE),
      `${JSON.stringify({ schema: 'node-profile/v1', appsRoot: path.join(root, 'assigned-deployments'), envRoot: path.join(root, 'etc'), webServer: { user: 'www-data' } })}\n`,
    );
    const repositoryRoot = path.join(assigned.runtimeRoot, 'repo.git');
    await mkdir(assigned.runtimeRoot, { recursive: true });
    await rename(fixture.repositoryRoot, repositoryRoot);
    const registryFile = path.join(
      assigned.runtimeRoot,
      'state/runtime/product-release-registry.json',
    );
    await mkdir(path.dirname(registryFile), { recursive: true });
    await initializeProductReleaseRegistry(registryFile);

    const buildDataRoot = path.join(root, 'build-data');
    const buildDataFile = path.join(buildDataRoot, 'catalog', 'catalog.json');
    await Bun.write(buildDataFile, '{"products":["example"]}\n');
    const fingerprints = buildDataFingerprints([
      await pinBuildDataSnapshot({ id: 'catalog', root: path.dirname(buildDataFile) }),
    ]);

    const entry = path.join(publisherRoot, 'scripts', 'deploy.ts');
    const runner = path.join(publisherRoot, 'scripts', 'runner.ts');
    const sdk = Bun.resolveSync('stitchdevkit/release', import.meta.dir);
    const adapters = Bun.resolveSync('stitchdevkit/release/adapters', import.meta.dir);
    const { runtimeRoot: _fixtureRuntimeRoot, ...unboundProject } = project;
    const projectDeclaration = {
      ...unboundProject,
      hostApps: { enabled: true },
      buildMode: 'portable-artifact',
      buildBounds: ['network'],
      buildData: [
        {
          id: 'catalog',
          describes: 'product catalogue',
          environmentName: 'BUILD_CATALOG',
        },
      ],
      verificationReportFile: 'verification/result.json',
      stateDirectories: [...unboundProject.stateDirectories, 'verification'],
      /* Declaration uses the new UTC default while the registry will hold Asia/Bangkok. */
      repositoryRoot,
      productRelease: { unit: utcUnit, registryFile, target },
    };

    await Bun.write(
      path.join(publisherRoot, 'scripts', 'deploy-config.ts'),
      `
import { defineReleaseDeployConfig } from ${JSON.stringify(sdk)};
import { createBunRuntimeAdapter, createStaticSupervisor } from ${JSON.stringify(adapters)};
/* The library is driven with a project already bound to the node's facts, as the runner binds it. */
import { boundReleaseProject } from ${JSON.stringify(path.join(import.meta.dir, 'fixtures/bound-release-project.ts'))};
const project = boundReleaseProject({
  ...${JSON.stringify(projectDeclaration)},
  runtime: createBunRuntimeAdapter({ packageFile: 'package.json', lockfile: 'bun.lock' }),
  processSupervisor: createStaticSupervisor(),
  commands: {
    ...${JSON.stringify(projectDeclaration.commands)},
    preflight: { executable: 'bun', args: ['-e', 'console.log("fixture preflight")'] },
  },
  probes: [{ id: 'site-ready', phase: 'post-activation', async verify({ releaseRoot }) {
    if (!(await Bun.file(releaseRoot + '/site/index.html').text()).startsWith('<h1>2026.')) {
      throw new Error('published site output is missing');
    }
  } }],
});
export const config = defineReleaseDeployConfig({
  project,
  projectRoot: ${JSON.stringify(publisherRoot)},
  artifactRoot: ${JSON.stringify(path.join(root, 'transport'))},
  runnerEntrypoint: ${JSON.stringify(runner)},
  componentGraph: {
    schemaVersion: 2,
    universalProbes: ['site-ready'],
    components: [{ id: 'fixture', inputs: ['scripts/**'], gates: ['fixture-gate'], builds: ['fixture-build'], outputs: ['site'] }],
  },
});
`,
    );
    await Bun.write(
      entry,
      `import { runReleaseProjectCommand } from ${JSON.stringify(sdk)};
import { config } from './deploy-config.ts';
await runReleaseProjectCommand({ declaration: { releaseDeployConfig: config }, projectRoot: config.projectRoot, args: ['deploy', ...Bun.argv.slice(2)] });\n`,
    );
    await Bun.write(
      runner,
      `import { runReleaseProjectCommand } from ${JSON.stringify(sdk)};
import { config } from './deploy-config.ts';
await runReleaseProjectCommand({ declaration: { releaseDeployConfig: config }, projectRoot: config.projectRoot, args: Bun.argv.slice(2) });\n`,
    );

    const version = '2026.12.04.1';
    await Bun.write(
      path.join(publisherRoot, 'package.json'),
      JSON.stringify({
        name: 'install-calendar-fixture',
        version,
        packageManager: `bun@${Bun.version}`,
        release: { kind: 'patch', audience: [], migration: '' },
      }),
    );
    await Bun.write(
      path.join(publisherRoot, 'CHANGELOG.md'),
      `## ${version}\n\nHistorical calendar release sealed under Asia/Bangkok.\n`,
    );
    await Bun.write(
      path.join(publisherRoot, 'scripts', 'version.ts'),
      `export const version = ${JSON.stringify(version)};\n`,
    );
    await git(publisherRoot, 'add', 'package.json', 'CHANGELOG.md', 'scripts');
    await git(publisherRoot, 'commit', '-m', `Calendar release ${version}`);
    await git(publisherRoot, 'tag', `v${version}`);
    await git(
      repositoryRoot,
      'fetch',
      publisherRoot,
      'refs/heads/main:refs/heads/main',
      `refs/tags/v${version}:refs/tags/v${version}`,
    );
    const sha = await git(publisherRoot, 'rev-parse', 'HEAD');
    const product = await inspectProductRelease({
      repositoryRoot,
      sha,
      unit: regionalUnit,
      registryFile,
      buildInputIds: Object.keys(fingerprints),
      buildInputFingerprints: fingerprints,
    });
    if (product.status !== 'ready') throw new Error(JSON.stringify(product));
    await Bun.write(
      path.join(publisherRoot, 'site', 'index.html'),
      `<h1>${version}</h1>\n`,
    );
    await Bun.write(path.join(publisherRoot, 'site', '404.html'), '<h1>missing</h1>\n');
    const trees = await hashOutputTrees(publisherRoot, ['site'], { project });
    const artifactRoot = path.join(
      artifactStore,
      product.release.identity.digest,
      target,
    );
    const identity = computeArtifactIdentity({
      release: product.release.identity,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    });
    await packReleaseArtifact({
      identity,
      artifactRoot,
      gates: await executedGatesFor({
        project,
        releaseRoot: publisherRoot,
        plan: staticSitePlan,
      }),
    });
    await publishProductRelease({
      registryFile,
      release: product.release,
      artifact: {
        target,
        platform: {
          os: process.platform,
          arch: process.arch,
          runtime: `bun@${Bun.version}`,
        },
        outputs: Object.fromEntries(
          Object.entries(trees).map(([output, digest]) => [output, { sha, digest }]),
        ),
      },
    });

    /* Direct selection succeeds across Asia/Bangkok -> UTC. */
    const selected = await selectInstallPublication({
      declaration: { unit: utcUnit, registryFile, target },
      version,
    });
    expect(selected.publication.release.unit.versionStrategy?.timeZone).toBe(
      'Asia/Bangkok',
    );

    /* Negative control 1: another unit.id still refuses. */
    await expect(
      selectInstallPublication({
        declaration: {
          unit: ReleaseUnitSchema.parse({ ...utcUnit, id: 'other-unit' }),
          registryFile,
          target,
        },
        version,
      }),
    ).rejects.toThrow('deployment-install-publication-missing');

    /* Negative control 2: changing another unit field or switching calendar <-> semantic refuses and names the field. */
    await expect(
      selectInstallPublication({
        declaration: {
          unit: ReleaseUnitSchema.parse({ ...utcUnit, targets: [target] }),
          registryFile,
          target,
        },
        version,
      }),
    ).rejects.toThrow('deployment-install-publication-unit-mismatch: targets');

    await expect(
      selectInstallPublication({
        declaration: {
          unit: ReleaseUnitSchema.parse({ ...baseUnit }),
          registryFile,
          target,
        },
        version,
      }),
    ).rejects.toThrow('deployment-install-publication-unit-mismatch: versionStrategy');

    /* Real CLI `deployment-install plan --version` and `apply --version` pass end-to-end. */
    const invoke = async (mode: 'plan' | 'apply', extra: string[]) => {
      const child = await runProcess(
        [
          'bun',
          entry,
          'deployment-install',
          mode,
          '--node-id',
          nodeId,
          '--project',
          'fixture',
          '--deployment',
          'primary',
          '--environment',
          'production',
          '--artifact-store',
          artifactStore,
          '--build-data-root',
          buildDataRoot,
          '--version',
          version,
          ...extra,
        ],
        publisherRoot,
        {
          environmentWith: {
            DEVKIT_NODE_ROOT: nodeRoot,
            DEVKIT_REFUSE_REAL_NODE_ROOT: '1',
          },
        },
      );
      if (!child.stdout) throw new Error(`CLI exited ${child.exitCode}: ${child.stderr}`);
      return {
        ...child,
        result: DeploymentInstallResultSchema.parse(JSON.parse(child.stdout)),
      };
    };

    const preview = await invoke('plan', []);
    expect(preview.exitCode, preview.stderr).toBe(0);
    if (preview.result.status !== 'planned') throw new Error(preview.stderr);
    expect(preview.result.plan.release.version).toBe(version);

    /*
     * Negative control 3: the plan judges the ports it would adopt against the node's registry,
     * so a port another deployment holds is refused while the plan is read, not after its digest
     * is confirmed. The site here is files and adopts no port; the judgment the plan runs is
     * asked directly, against the same node.
     */
    const foreignPort = 3987;
    const imported = await importDeploymentPlacement({
      stateRoot,
      placement: {
        identity: { ...deployment, projectId: 'other-project' },
        runtimeRoot: path.join(root, 'other-runtime'),
        port: { variable: 'PORT', port: foreignPort },
      },
    });
    expect(imported.status).toBe('imported');
    const filed = await readDeploymentReservations(stateRoot);
    const served = (port: number): Parameters<typeof assertServedPortsAdoptable>[0] => ({
      stateRoot,
      identity: deployment,
      ports: { PORT: { port, source: 'passport', domain: 'fixture.example' } },
    });
    await expect(assertServedPortsAdoptable(served(foreignPort))).rejects.toThrow(
      'deployment-port-adoption-refused: fixture/primary/production is served on 3987 (passport site fixture.example) for PORT, and port 3987 is held by other-project/primary/production',
    );
    /* A free port passes, and judging it writes nothing. */
    await expect(assertServedPortsAdoptable(served(3988))).resolves.toBeUndefined();
    expect(await readDeploymentReservations(stateRoot)).toEqual(filed);

    const applied = await invoke('apply', ['--confirm', preview.result.plan.digest]);
    expect(applied.exitCode, applied.stderr).toBe(0);
    expect(applied.result).toMatchObject({
      status: 'installed',
      installed: { version, sha },
    });
  }, 180_000);
});
