import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { computeArtifactIdentity } from '../../src/artifact/hermetic-artifact.ts';
import {
  buildDataFingerprints,
  pinBuildDataSnapshot,
} from '../../src/build/build-data.ts';
import { repositoryHalf } from '../../src/contract/project.ts';
import { DeploymentInstallResultSchema } from '../../src/deployment/install-contract.ts';
import { nodePolicyDirectory } from '../../src/deployment/node-facts.ts';
import {
  assignDeploymentRoot,
  issuedDeploymentRoot,
} from '../../src/deployment/roots.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { packReleaseArtifact } from '../../src/engine/release-artifact.ts';
import { assignNodeIdentity } from '../../src/host-apps/node-identity.ts';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../../src/host-apps/profile.ts';
import { NODE_PROFILE_FILE } from '../../src/node/policy/node-profile-contract.ts';
import { inspectProductRelease } from '../../src/product/product-release-preflight.ts';
import {
  initializeProductReleaseRegistry,
  publishProductRelease,
} from '../../src/product/product-release-registry.ts';
import { ReleaseUnitSchema } from '../../src/release/unit-contract.ts';
import { executedGatesFor, writeFixturePassport } from '../project-fixture.ts';
import { staticSiteFixture, staticSitePlan } from './static-site.ts';

export const nodeId = 'clean-node';
export const target = 'receiver';
export const deployment = {
  schemaVersion: 1,
  projectId: 'fixture',
  deploymentId: 'primary',
  environment: 'production',
} satisfies Parameters<typeof assignDeploymentRoot>[0]['identity'];
const unit = ReleaseUnitSchema.parse({
  id: 'fixture',
  kind: 'application',
  manifest: 'package.json',
  changelog: 'CHANGELOG.md',
  tagPrefix: 'v',
  shippingPaths: ['scripts', 'bun.lock'],
  targets: [target, 'other'],
  members: [],
  zeroMajorBreaking: 'minor',
});

/** The name the served role's passport site is placed on. */
export const servedDomain = 'api.example.test';

/**
 * The fixture as an application with a role that listens: one process reading its port from
 * `PORT`, placed by the passport on `servedDomain` and served there today on `port`. The plan
 * of such a release adopts that port, so it is what proves the plan judges the port before it
 * is confirmed. The supervisor is a double that plans and never activates.
 */
function servedRole(unboundProject: ReturnType<typeof repositoryHalf>, port: number) {
  return {
    declaration: {
      processes: [
        {
          name: 'fixture-api',
          cwd: '.',
          executable: 'site/index.html',
          outputs: ['site'],
          stateRootEnv: [],
          portEnv: ['PORT'],
          logs: {
            out: 'logs/out.log',
            error: 'logs/error.log',
            combined: 'logs/combined.log',
          },
        },
      ],
      environmentNames: {
        required: unboundProject.environmentNames?.required ?? [],
        ports: ['PORT'],
      },
      runtimeManifest: {
        ...unboundProject.runtimeManifest,
        targets: [
          {
            kind: 'systemd',
            id: 'api',
            unit: 'fixture-api.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 128, cpuPercent: 25 },
            operator: {
              app: 'fixture',
              process: 'fixture-api',
              log: { kind: 'journal' },
              boot: {
                unitFragmentSha256: 'a'.repeat(64),
                executable: 'site/index.html',
                cwd: '.',
                environmentFile: '.env',
                probe: {
                  kind: 'http',
                  url: `http://127.0.0.1:${port}/health`,
                  timeoutMs: 1_000,
                },
              },
            },
          },
        ],
      },
    },
    sites: [{ domain: servedDomain, environment: 'production', target: 'api', port }],
    supervisor: `{ id: 'systemd', runtimeBindings: { kind: 'systemd', processes: { 'fixture-api': { unit: 'fixture-api.service' } } }, async inspect() { return {}; }, async plan() { return {}; }, async activate() { throw new Error('the fixture plans and never activates'); }, async assertHealthy() {} }`,
  };
}

/**
 * A node prepared to install the fixture's published release. `registered: false` is the first
 * install on a fresh node: the registry holds no root yet, and the node places it by its profile.
 * `servedPort` makes the release an application served today on that port (`servedRole`).
 */
export async function fixtureForInstall(
  options: { registered?: boolean; servedPort?: number } = {},
) {
  const { fixture, project } = await staticSiteFixture();
  const { publisherRoot, root } = fixture;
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
  const appsRoot = path.join(root, 'assigned-deployments');
  const assigned =
    options.registered === false
      ? null
      : await assignDeploymentRoot({
          stateRoot,
          identity: deployment,
          issuedBase: appsRoot,
        });
  if (assigned !== null && assigned.status !== 'assigned')
    throw new Error('fixture root unavailable');
  const runtimeRoot =
    assigned?.runtimeRoot ??
    issuedDeploymentRoot({ base: appsRoot, identity: deployment });
  /*
   * The install runs on the node, and the node answers where the deployment's repository and
   * registry are: under the root it registered, by the profile the node holds.
   */
  await writeFile(
    path.join(nodePolicyDirectory(nodeRoot), NODE_PROFILE_FILE),
    `${JSON.stringify({ schema: 'node-profile/v1', appsRoot, envRoot: path.join(root, 'etc'), webServer: { user: 'www-data' } })}\n`,
  );
  const repositoryRoot = path.join(runtimeRoot, 'repo.git');
  await mkdir(runtimeRoot, { recursive: true });
  await rename(fixture.repositoryRoot, repositoryRoot);
  const registryFile = path.join(
    runtimeRoot,
    'state/runtime/product-release-registry.json',
  );
  await mkdir(path.dirname(registryFile), { recursive: true });
  await initializeProductReleaseRegistry(registryFile);
  const buildDataRoot = path.join(root, 'build-data');
  const buildDataFile = path.join(buildDataRoot, 'catalog', 'catalog.json');
  const buildDataBytes = '{"products":["example"]}\n';
  await Bun.write(buildDataFile, buildDataBytes);
  const fingerprints = buildDataFingerprints([
    await pinBuildDataSnapshot({ id: 'catalog', root: path.dirname(buildDataFile) }),
  ]);
  const nodeEnvironment = {
    DEVKIT_NODE_ROOT: nodeRoot,
    DEVKIT_REFUSE_REAL_NODE_ROOT: '1',
  };

  const entry = path.join(publisherRoot, 'scripts', 'deploy.ts');
  const runner = path.join(publisherRoot, 'scripts', 'runner.ts');
  const sdk = Bun.resolveSync('stitchdevkit/release', import.meta.dir);
  const adapters = Bun.resolveSync('stitchdevkit/release/adapters', import.meta.dir);
  /* What the consumer writes: the repository half; the node answers the rest. */
  const unboundProject = repositoryHalf(project);
  const served =
    options.servedPort === undefined
      ? null
      : servedRole(unboundProject, options.servedPort);
  if (served) await writeFixturePassport(publisherRoot, served.sites, {});
  const projectDeclaration = {
    ...unboundProject,
    ...served?.declaration,
    hostApps: { enabled: true },
    buildMode: 'portable-artifact',
    buildBounds: ['network'],
    buildData: [
      { id: 'catalog', describes: 'product catalogue', environmentName: 'BUILD_CATALOG' },
    ],
    verificationReportFile: 'verification/result.json',
    stateDirectories: [...unboundProject.stateDirectories, 'verification'],
    productRelease: { unit, target },
  };
  await Bun.write(
    path.join(publisherRoot, 'scripts', 'deploy-config.ts'),
    `
import { defineReleaseDeployConfig, defineReleaseProject } from ${JSON.stringify(sdk)};
import { createBunRuntimeAdapter, createStaticSupervisor } from ${JSON.stringify(adapters)};
const project = defineReleaseProject({
  ...${JSON.stringify(projectDeclaration)},
  runtime: createBunRuntimeAdapter({ packageFile: 'package.json', lockfile: 'bun.lock' }),
  processSupervisor: ${served?.supervisor ?? 'createStaticSupervisor()'},
  commands: {
    ...${JSON.stringify(projectDeclaration.commands)},
    preflight: {
      executable: 'bun',
      args: ['-e', Bun.env.DEVKIT_INSTALL_FIXTURE_PREFLIGHT ?? 'console.log("fixture preflight")'],
    },
  },
  probes: [{ id: 'site-ready', phase: 'post-activation', async verify({ releaseRoot }) {
    if (!(await Bun.file(releaseRoot + '/site/index.html').text()).startsWith('<h1>1.0.')) {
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
    components: [{ id: 'fixture', inputs: ['scripts/**'], gates: ['fixture-gate'], builds: ['fixture-build'], outputs: ['site']${served ? ", processes: ['fixture-api']" : ''} }],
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

  const releaseFixture = async (version: string) => {
    await Bun.write(
      path.join(publisherRoot, 'package.json'),
      JSON.stringify({
        name: 'install-fixture',
        version,
        packageManager: `bun@${Bun.version}`,
        release: { kind: 'patch', audience: [], migration: '' },
      }),
    );
    await Bun.write(
      path.join(publisherRoot, 'CHANGELOG.md'),
      `## ${version}\n\nServe release ${version} from the site.\n`,
    );
    await Bun.write(
      path.join(publisherRoot, 'scripts', 'version.ts'),
      `export const version = ${JSON.stringify(version)};\n`,
    );
    await git(
      publisherRoot,
      'add',
      'package.json',
      'CHANGELOG.md',
      'scripts',
      '.passport.json',
    );
    await git(publisherRoot, 'commit', '-m', `Fixture version ${version}`);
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
      unit,
      registryFile,
      buildInputIds: Object.keys(fingerprints),
      buildInputFingerprints: fingerprints,
    });
    if (product.status !== 'ready') throw new Error(JSON.stringify(product));
    const html = `<h1>${version}</h1>\n`;
    await Bun.write(path.join(publisherRoot, 'site', 'index.html'), html);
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
    const deliver = async (root: string) =>
      packReleaseArtifact({
        identity,
        artifactRoot: root,
        gates: await executedGatesFor({
          project,
          releaseRoot: publisherRoot,
          plan: staticSitePlan,
        }),
      });
    const manifest = await deliver(artifactRoot);
    const publication = await publishProductRelease({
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
    return { version, sha, html, artifactRoot, manifest, publication };
  };

  const invoke = async (
    mode: 'plan' | 'apply',
    flags: string[] = [],
    options: { omitBuildData?: boolean; preflight?: string } = {},
  ) => {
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
        ...(options.omitBuildData ? [] : ['--build-data-root', buildDataRoot]),
        ...flags,
      ],
      publisherRoot,
      {
        environmentWith: {
          ...nodeEnvironment,
          DEVKIT_INSTALL_FIXTURE_PREFLIGHT: options.preflight,
        },
      },
    );
    if (!child.stdout) throw new Error(`CLI exited ${child.exitCode}: ${child.stderr}`);
    return {
      ...child,
      result: DeploymentInstallResultSchema.parse(JSON.parse(child.stdout)),
    };
  };
  return {
    fixture,
    runtimeRoot,
    nodeEnvironment,
    registryFile,
    artifactStore,
    nodeRoot,
    profileFile,
    profile,
    catalogFile: path.join(stateRoot, 'catalog.json'),
    buildDataFile,
    buildDataBytes,
    releaseFixture,
    invoke,
  };
}
