import { expect } from 'bun:test';
import { mkdir, readdir, readFile, readlink, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256, lstatOrNull } from 'stitchdevkit';
import { git } from '../../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { createBunRuntimeAdapter } from '../../src/adapters/bun-runtime.ts';
import { createStaticSupervisor } from '../../src/adapters/static.ts';
import { computeArtifactIdentity } from '../../src/artifact/hermetic-artifact.ts';
import {
  buildDataFingerprints,
  pinBuildDataSnapshot,
} from '../../src/build/build-data.ts';
import { defineReleaseDeployConfig } from '../../src/contract/deploy-config.ts';
import { repositoryHalf } from '../../src/contract/project.ts';
import { DeploymentInstallResultSchema } from '../../src/deployment/install-contract.ts';
import { nodePolicyDirectory } from '../../src/deployment/node-facts.ts';
import { assignDeploymentRoot } from '../../src/deployment/roots.ts';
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
import { executedGatesFor } from '../project-fixture.ts';
import { boundReleaseProject } from './bound-release-project.ts';
import { staticSiteFixture, staticSitePlan } from './static-site.ts';

export const envInstallNodeId = 'env-install-node';
export const envInstallTarget = 'receiver';
export const envInstallDeployment = {
  schemaVersion: 1,
  projectId: 'fixture',
  deploymentId: 'primary',
  environment: 'production',
} satisfies Parameters<typeof assignDeploymentRoot>[0]['identity'];

const PREFLIGHT_SCRIPT =
  'const secret = process.env.APP_SECRET; if (!secret) { console.error("APP_SECRET absent"); process.exit(42); } console.log("preflight-env-ok:" + secret.length);';

const unit = ReleaseUnitSchema.parse({
  id: 'fixture',
  kind: 'application',
  manifest: 'package.json',
  changelog: 'CHANGELOG.md',
  tagPrefix: 'v',
  shippingPaths: ['scripts', 'bun.lock'],
  targets: [envInstallTarget],
  members: [],
  zeroMajorBreaking: 'minor',
});

export async function snapshotTree(root: string) {
  if (!(await lstatOrNull(root))) return null;
  const entries = (await readdir(root, { recursive: true, withFileTypes: true })).sort(
    (left, right) =>
      path
        .join(left.parentPath, left.name)
        .localeCompare(path.join(right.parentPath, right.name)),
  );
  return Promise.all(
    entries.map(async (entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const value = entry.isSymbolicLink()
        ? await readlink(file)
        : entry.isFile()
          ? await fileSha256(file)
          : null;
      return { file, value };
    }),
  );
}

export async function assertCanaryAbsentUnder(
  roots: readonly string[],
  canary: string,
  allowedPaths: ReadonlySet<string>,
): Promise<void> {
  for (const root of roots) {
    if (!(await lstatOrNull(root))) continue;
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = path.resolve(entry.parentPath, entry.name);
      if (allowedPaths.has(fullPath)) continue;
      expect(
        await readFile(fullPath, 'utf8'),
        `secret canary leaked into ${fullPath}`,
      ).not.toContain(canary);
    }
  }
}

export async function createEnvInstallFixture() {
  const { fixture, project } = await staticSiteFixture();
  const { publisherRoot, root } = fixture;
  const artifactStore = path.join(root, 'published-artifacts');

  const nodeRoot = path.join(root, 'node');
  const { profileFile, stateRoot } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    nodeId: envInstallNodeId,
    environment: 'production',
    stateRoot,
  });
  await mkdir(path.dirname(profileFile), { recursive: true });
  await Bun.write(profileFile, JSON.stringify(profile));
  await assignNodeIdentity({
    stateRoot,
    requestedNodeId: envInstallNodeId,
    version: '0.1.0',
  });

  const assigned = await assignDeploymentRoot({
    stateRoot,
    identity: envInstallDeployment,
    issuedBase: path.join(root, 'assigned-deployments'),
  });
  if (assigned.status !== 'assigned') throw new Error('fixture root unavailable');
  const { runtimeRoot } = assigned;
  /*
   * The install runs on the node, and the node answers where the deployment's repository, registry
   * and environment file are, by the profile it holds: under the root it registered, and the
   * environment file under its environment root.
   */
  const envRoot = path.join(root, 'etc');
  await writeFile(
    path.join(nodePolicyDirectory(nodeRoot), NODE_PROFILE_FILE),
    `${JSON.stringify({ schema: 'node-profile/v1', appsRoot: path.join(root, 'assigned-deployments'), envRoot, webServer: { user: 'www-data' } })}\n`,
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
  const environmentFile = path.join(
    envRoot,
    envInstallDeployment.projectId,
    `${envInstallDeployment.environment}.env`,
  );
  const backupDir = path.join(runtimeRoot, 'state', 'runtime', 'environment-backups');
  const failActivationMarker = path.join(root, 'fail-activation.marker');
  const observedHashFile = path.join(root, 'observed-secret.hash');

  const buildDataRoot = path.join(root, 'build-data');
  const buildDataFile = path.join(buildDataRoot, 'catalog', 'catalog.json');
  await Bun.write(buildDataFile, '{"products":["example"]}\n');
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
  const rootSdk = Bun.resolveSync('stitchdevkit', import.meta.dir);
  const adapters = Bun.resolveSync('stitchdevkit/release/adapters', import.meta.dir);
  /* What the consumer writes: the repository half; the node answers the rest. */
  const unboundProject = repositoryHalf(project);
  const hostApps: { enabled: true } = { enabled: true };
  const buildMode = 'portable-artifact';
  const buildBounds: ('environment' | 'network')[] = ['network'];
  const projectDeclaration = {
    ...unboundProject,
    environmentNames: { required: ['APP_SECRET'] },
    hostApps,
    buildMode,
    buildBounds,
    buildData: [
      { id: 'catalog', describes: 'product catalogue', environmentName: 'BUILD_CATALOG' },
    ],
    verificationReportFile: 'verification/result.json',
    stateDirectories: [...unboundProject.stateDirectories, 'verification'],
    productRelease: { unit, target: envInstallTarget },
  };

  await Bun.write(
    path.join(publisherRoot, 'scripts', 'deploy-config.ts'),
    `import { canonicalDigest } from ${JSON.stringify(rootSdk)};
import { defineReleaseDeployConfig, defineReleaseProject } from ${JSON.stringify(sdk)};
import { createBunRuntimeAdapter, createStaticSupervisor } from ${JSON.stringify(adapters)};
const project = defineReleaseProject({
  ...${JSON.stringify(projectDeclaration)},
  runtime: createBunRuntimeAdapter({ packageFile: 'package.json', lockfile: 'bun.lock' }),
  processSupervisor: createStaticSupervisor(),
  commands: {
    ...${JSON.stringify(projectDeclaration.commands)},
    preflight: { executable: 'bun', args: ['-e', Bun.env.DEVKIT_INSTALL_FIXTURE_PREFLIGHT ?? ${JSON.stringify(PREFLIGHT_SCRIPT)}] },
  },
  probes: [{
    id: 'site-ready',
    phase: 'post-activation',
    async verify({ releaseRoot, environment }) {
      if (!(await Bun.file(releaseRoot + '/site/index.html').text()).startsWith('<h1>1.0.')) throw new Error('published site output is missing');
      if (!environment.APP_SECRET) throw new Error('APP_SECRET missing in probe environment');
      await Bun.write(${JSON.stringify(observedHashFile)}, canonicalDigest(environment.APP_SECRET));
      if (await Bun.file(${JSON.stringify(failActivationMarker)}).exists()) throw new Error('intentional-activation-failure');
    },
  }],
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
});\n`,
  );
  await Bun.write(
    entry,
    `import { runReleaseProjectCommand } from ${JSON.stringify(sdk)};\nimport { config } from './deploy-config.ts';\nawait runReleaseProjectCommand({ declaration: { releaseDeployConfig: config }, projectRoot: config.projectRoot, args: ['deploy', ...Bun.argv.slice(2)] });\n`,
  );
  await Bun.write(
    runner,
    `import { runReleaseProjectCommand } from ${JSON.stringify(sdk)};\nimport { config } from './deploy-config.ts';\nawait runReleaseProjectCommand({ declaration: { releaseDeployConfig: config }, projectRoot: config.projectRoot, args: Bun.argv.slice(2) });\n`,
  );

  const releaseFixture = async (version: string) => {
    await Bun.write(
      path.join(publisherRoot, 'package.json'),
      JSON.stringify({
        name: 'install-env-fixture',
        version,
        packageManager: `bun@${Bun.version}`,
        release: { kind: 'patch', audience: [], migration: '' },
      }),
    );
    await Bun.write(
      path.join(publisherRoot, 'CHANGELOG.md'),
      `## ${version}\n\nServe release ${version}.\n`,
    );
    await Bun.write(
      path.join(publisherRoot, 'scripts', 'version.ts'),
      `export const version = ${JSON.stringify(version)};\n`,
    );
    await git(publisherRoot, 'add', 'package.json', 'CHANGELOG.md', 'scripts');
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
    await Bun.write(
      path.join(publisherRoot, 'site', 'index.html'),
      `<h1>${version}</h1>\n`,
    );
    await Bun.write(path.join(publisherRoot, 'site', '404.html'), '<h1>missing</h1>\n');
    const trees = await hashOutputTrees(publisherRoot, ['site'], { project });
    const artifactRoot = path.join(
      artifactStore,
      product.release.identity.digest,
      envInstallTarget,
    );
    const identity = computeArtifactIdentity({
      release: product.release.identity,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    });
    const manifest = await packReleaseArtifact({
      identity,
      artifactRoot,
      gates: await executedGatesFor({
        project,
        releaseRoot: publisherRoot,
        plan: staticSitePlan,
      }),
    });
    const publication = await publishProductRelease({
      registryFile,
      release: product.release,
      artifact: {
        target: envInstallTarget,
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
    return { version, sha, artifactRoot, manifest, publication };
  };

  const invoke = async (
    mode: 'plan' | 'apply',
    flags: string[] = [],
    options: { stdin?: Uint8Array; preflight?: string; umask?: string } = {},
  ) => {
    const cliArgs = [
      'bun',
      entry,
      'deployment-install',
      mode,
      '--node-id',
      envInstallNodeId,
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
      ...flags,
    ];
    const argv: [string, ...string[]] = options.umask
      ? ['sh', '-c', `umask ${options.umask} && exec "$@"`, '_', ...cliArgs]
      : ['bun', ...cliArgs.slice(1)];
    const child = await runProcess(argv, publisherRoot, {
      environmentWith: {
        ...nodeEnvironment,
        DEVKIT_INSTALL_FIXTURE_PREFLIGHT: options.preflight,
      },
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
    if (!child.stdout) throw new Error(`CLI exited ${child.exitCode}: ${child.stderr}`);
    return {
      ...child,
      result: DeploymentInstallResultSchema.parse(JSON.parse(child.stdout)),
    };
  };

  const config = defineReleaseDeployConfig({
    project: boundReleaseProject({
      ...projectDeclaration,
      repositoryRoot,
      runtimeRoot,
      environmentFile,
      productRelease: { ...projectDeclaration.productRelease, registryFile },
      buildMode: 'portable-artifact',
      runtime: createBunRuntimeAdapter({
        packageFile: 'package.json',
        lockfile: 'bun.lock',
      }),
      processSupervisor: createStaticSupervisor(),
      commands: {
        ...projectDeclaration.commands,
        preflight: { executable: 'bun', args: ['-e', PREFLIGHT_SCRIPT] },
      },
      probes: [{ id: 'site-ready', phase: 'post-activation', async verify() {} }],
    }),
    projectRoot: publisherRoot,
    artifactRoot: path.join(root, 'transport'),
    runnerEntrypoint: runner,
    componentGraph: {
      schemaVersion: 2,
      universalProbes: ['site-ready'],
      components: [
        {
          id: 'fixture',
          inputs: ['scripts/**'],
          gates: ['fixture-gate'],
          builds: ['fixture-build'],
          outputs: ['site'],
        },
      ],
    },
  });

  return {
    root,
    publisherRoot,
    runtimeRoot,
    nodeRoot,
    profileFile,
    profile,
    stateRoot,
    artifactStore,
    buildDataRoot,
    config,
    environmentFile,
    backupDir,
    failActivationMarker,
    observedHashFile,
    nodeEnvironment,
    releaseFixture,
    invoke,
  };
}
