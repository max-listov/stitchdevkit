import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  assertPackedPackageContract,
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from 'stitchdevkit';
import { runPackagedCliSmoke } from './packaged-cli-smoke.ts';
import { typecheckPackagedConsumer } from './packaged-consumer-typecheck.ts';
import { runPackagedSingleArtifactSmoke } from './packaged-release-without-quality.ts';
import {
  runPackagedRuntimeOwnerSmoke,
  withPackagedRuntimeOwnerSmoke,
} from './packaged-runtime-owner-smoke.ts';

/** Every command of the packaged smoke finishes inside its own deadline; an install and a build are the longest. */
const SMOKE_COMMAND_TIMEOUT_MS = 10 * 60_000;
const SMOKE_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;

async function runOutcome(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const outcome = await runFiniteCommand({
    argv: [input.command, ...input.args],
    cwd: input.cwd,
    environment: input.env
      ? declaredEnvironment({ ...Bun.env, ...input.env })
      : 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: SMOKE_OUTPUT_MAX_BYTES } },
    timeoutMs: SMOKE_COMMAND_TIMEOUT_MS,
  });
  /*
   * A signalled command exits with no code and an empty stderr, which reads as a
   * silent failure. Naming the signal is what turned "git add failed" into
   * "git add was killed", and the difference cost several passes to find.
   */
  if (outcome.exitCode === null)
    throw new Error(
      `Command killed by ${outcome.signal}: ${input.command} ${input.args.join(' ')}`,
    );
  return {
    exitCode: outcome.exitCode,
    stdout: commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }),
    stderr: commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
  };
}

async function run(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}): Promise<string> {
  const outcome = await runOutcome(input);
  if (outcome.exitCode !== 0) {
    throw new Error(
      `Command failed (${outcome.exitCode}): ${input.command} ${input.args.join(' ')}\n${outcome.stderr}`,
    );
  }
  return outcome.stdout;
}

function runnerSource(): string {
  return `const NativeResponse = Response;
globalThis.Response = class Response extends NativeResponse {
  async bytes() { return this.arrayBuffer(); }
};
const binaryProbe = await new Response(new Uint8Array([1])).bytes();
if (!(binaryProbe instanceof ArrayBuffer)) {
  throw new Error('Packaged smoke did not install the alternate Response.bytes() shape');
}
const { runReleaseEngineCli } = await import('stitchdevkit/release');
const revisionPublication = await import('stitchdevkit/release/node-control');
if (Object.keys(revisionPublication).length === 0) {
  throw new Error('Packaged revision-publication subpath is empty');
}
const { readNodeNamedRuns, NodeNamedRunSnapshotSchema, readNodeRunProgress, NodeRunProgressSnapshotSchema } = await import('stitchdevkit/release/run-observation');
NodeNamedRunSnapshotSchema.parse(await readNodeNamedRuns());
NodeRunProgressSnapshotSchema.parse(await readNodeRunProgress());
let removedSubpathResolved = false;
try {
  await import('stitchdevkit/release/node-control/' + ['hot', 'fix'].join(''));
  removedSubpathResolved = true;
} catch {
  // Not resolving is the expected answer: the removed subpath is gone from the package.
}
if (removedSubpathResolved) throw new Error('Removed packaged release-kind subpath still resolves');
if (typeof runReleaseEngineCli !== 'function') throw new Error('Packaged release entry has no engine runner');
const { defineReleaseProject } = await import('stitchdevkit/release');
console.log(JSON.stringify({ releaseProjectDefinable: typeof defineReleaseProject === 'function' }));
`;
}

/*
 * What two reads of the same host must agree on: everything but the moments and the live
 * measurements. A process that runs between the two reads moves its uptime, CPU and memory and
 * the time each was captured, and on a host whose PM2 runs anything that made the comparison red.
 */
const MEASURED_SNAPSHOT_FIELDS = new Set([
  'capturedAt',
  'checkedAt',
  'uptimeMs',
  'cpuUsageNSec',
  'cpuUsageNSecExact',
  'cpuPercent',
  'memoryCurrentBytes',
  'memoryPeakBytes',
  'memoryHighBytes',
  'memoryLimitBytes',
  'tasksCurrent',
  'metricEvidence',
]);
function stableSnapshot(snapshot: unknown): string {
  return JSON.stringify(snapshot, (key, value) =>
    MEASURED_SNAPSHOT_FIELDS.has(key) ? undefined : value,
  );
}

type SmokeInput = Parameters<typeof runPackagedConsumerSmoke>[0];

/** The consumer's `scripts/release` package: what it depends on, and the runner that imports the entry. */
async function writeReleaseFixture(
  input: SmokeInput,
  releaseRoot: string,
  archivePath: string,
): Promise<void> {
  await writeFile(
    path.join(releaseRoot, 'package.json'),
    `${JSON.stringify(
      {
        private: true,
        type: 'module',
        scripts: { 'devkit:doctor': 'devkit-doctor . --json' },
        /* Pinned: `bun-types` asks for `@types/node: *`, and DefinitelyTyped's `latest`
         * tag points at an older line than bun's own declarations are written against, so
         * an unpinned consumer install typechecks bun's types red. Bump it deliberately. */
        devDependencies: {
          typescript: '7.0.2',
          '@types/bun': '1.4.5',
          '@types/node': '26.5.1',
        },
        dependencies: {
          ...(input.stitchkit === undefined ? {} : { stitchkit: input.stitchkit }),
          stitchdevkit: `file:${archivePath}`,
        },
      },
      null,
      2,
    )}\n`,
  );
  /* The declaration a real checkout carries; the engine seals its key into the manifest. */
  await writeFile(
    path.join(input.consumerRoot, '.passport.json'),
    `${JSON.stringify(
      { schemaVersion: 1, identity: { repositoryId: 'owner/packaged-consumer' } },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(releaseRoot, 'runner.ts'), runnerSource());
  /*
   * The cache first and the registry for what it lacks. `--offline` had nothing to
   * prove — the release is online, and the packed archives are local files either
   * way — and it depended on a Bun detail: 1.3 resolved a range from the extracted
   * package in the cache, 1.4 resolves only from a cached manifest, which an install
   * from a lockfile never writes. So upgrading Bun failed the release on
   * `no cached manifest` with nothing wrong in the package.
   */
  await run({
    command: 'bun',
    args: ['install', '--ignore-scripts', '--prefer-offline'],
    cwd: releaseRoot,
  });
}

/** The doctor script of the packed package reaches a diagnosis, and the package declares what it should. */
async function probePackedPackage(releaseRoot: string) {
  const doctor = await runOutcome({
    command: 'bun',
    args: ['run', 'devkit:doctor'],
    cwd: releaseRoot,
  });
  if (doctor.exitCode !== 1 || JSON.parse(doctor.stdout).state !== 'not-adopted')
    throw new Error(`Packed doctor script did not reach diagnosis: ${doctor.stderr}`);
  const releaseMetadata = JSON.parse(
    await Bun.file(
      path.join(releaseRoot, 'node_modules/stitchdevkit/package.json'),
    ).text(),
  );
  if (typeof releaseMetadata.bin?.['devkit-apps-install'] !== 'string')
    throw new Error('Packed release package is missing bin devkit-apps-install');
  return releaseMetadata;
}

/**
 * The binaries a consumer still receives. The three release reads that used
 * to be listed here — observation, receipt and log — are service operations
 * now, so a packed package that still shipped them would be shipping the path
 * this release removed. What a consumer needs from the package is the
 * installer and the multicall entry; the reads it reaches over the contract.
 */
function assertPackedBinaries(releaseMetadata: { bin?: Record<string, unknown> }): void {
  for (const command of ['devkit-apps-install']) {
    if (typeof releaseMetadata.bin?.[command] !== 'string') {
      throw new Error(`Packed release package is missing bin ${command}`);
    }
  }
  /* The node's own programs are installed on the node by the installer, never linked into a project's `.bin`. */
  for (const withdrawn of [
    'apps',
    'devkit',
    'node-epoch',
    'node-maintenance-receipt-read',
    'node-release-log-follow',
    'node-release-observation-read',
    'node-release-receipt-read',
    'node-release-log-read',
  ]) {
    if (releaseMetadata.bin?.[withdrawn] !== undefined) {
      throw new Error(`Packed release package still ships bin ${withdrawn}`);
    }
  }
}

/** Install the host programs from the packed package and check what the receipt says was installed. */
async function installHostApps(releaseRoot: string, hostRoot: string) {
  await writeFile(
    path.join(releaseRoot, 'install-host.ts'),
    [
      "import path from 'node:path';",
      "import { installHostApps } from 'stitchdevkit/release';",
      `const receipt = await installHostApps({packageRoot:path.join(import.meta.dir,'node_modules/stitchdevkit'),targetRoot:${JSON.stringify(hostRoot)},nodeId:'smoke-node'});`,
      'console.log(JSON.stringify(receipt));',
    ].join('\n'),
  );
  const installReceipt = JSON.parse(
    await run({ command: 'bun', args: ['install-host.ts'], cwd: releaseRoot }),
  );
  if (installReceipt.schema !== 'host-apps-install-receipt/v2') {
    throw new Error('Packaged host installer returned an invalid receipt');
  }
  /* Keyed by the name on disk, which is also the name in a wire allowlist. */
  for (const command of [
    'apps',
    'node-release-runs-read',
    'node-maintenance-receipt-read',
    'node-release-log-follow',
    'node-read-service',
  ]) {
    if (typeof installReceipt.commands?.[command] !== 'string') {
      throw new Error(`Packaged host installer omitted ${command}`);
    }
  }
  const nodeReadService = installReceipt.commands?.['node-read-service'];
  if (typeof nodeReadService !== 'string')
    throw new Error('Packaged host installer omitted node-read-service');
  /*
   * And the reads that moved to the contract are not on the machine at all.
   * A command removed from the source list and still installed is the state
   * this whole change exists to leave behind, and it is invisible from the
   * source tree — only an install receipt can say what a node received.
   */
  for (const withdrawn of [
    'node-surface-read',
    'node-targets-read',
    'node-release-observation-read',
    'node-release-receipt-read',
    'node-release-log-read',
  ]) {
    if (installReceipt.commands?.[withdrawn] !== undefined) {
      throw new Error(`Packaged host installer still installs ${withdrawn}`);
    }
  }
  const executable: unknown = installReceipt.executable;
  if (typeof executable !== 'string')
    throw new Error('Packaged host installer omitted its executable');
  return { executable, nodeReadService };
}

/** The installed `apps` program answers without the consumer's dependencies on the machine. */
async function probeInstalledApps(
  releaseRoot: string,
  hostRoot: string,
  executable: string,
): Promise<void> {
  const nodeEnvironment = { DEVKIT_NODE_ROOT: hostRoot };
  const absentCutoverRoot = path.join(hostRoot, 'absent-cutover-target');
  const cutoverPreviewFile = path.join(releaseRoot, 'identity-cutover-preview.json');
  await writeFile(
    cutoverPreviewFile,
    JSON.stringify({
      schema: 'host-apps-identity-cutover-request/v1',
      sourceIdentity: {
        schemaVersion: 1,
        projectId: 'missing-source',
        deploymentId: 'primary',
        environment: 'production',
      },
      targetRuntimeRoot: absentCutoverRoot,
      targetReleaseSha: '0'.repeat(40),
      expectedCatalogRevision: 0,
    }),
  );
  const call = (args: string[]) =>
    run({ command: executable, args, cwd: releaseRoot, env: nodeEnvironment });
  const callOutcome = (args: string[]) =>
    runOutcome({ command: executable, args, cwd: releaseRoot, env: nodeEnvironment });
  const installedSnapshot = JSON.parse(await call(['--json']));
  if (installedSnapshot.schema !== 'host-apps-snapshot/v2') {
    throw new Error('Packaged host executable returned an invalid snapshot');
  }
  const explicitSnapshot = JSON.parse(await call(['list', '--json']));
  if (stableSnapshot(explicitSnapshot) !== stableSnapshot(installedSnapshot)) {
    throw new Error('Packaged apps default command changed canonical snapshot fields');
  }
  const help = await call(['--help']);
  if (
    !help.includes('Commands:') ||
    !help.includes('restart') ||
    !help.includes('identity-cutover-preview') ||
    !help.includes('identity-cutover-execute')
  ) {
    throw new Error('Packaged apps help surface is incomplete');
  }
  const cutoverPreview = await callOutcome([
    'identity-cutover-preview',
    cutoverPreviewFile,
    '--json',
  ]);
  const cutoverOutcome = JSON.parse(cutoverPreview.stdout);
  if (
    cutoverPreview.exitCode !== 1 ||
    cutoverOutcome.schema !== 'host-apps-identity-cutover-preview/v1' ||
    cutoverOutcome.status !== 'refused' ||
    cutoverOutcome.reason !== 'source-deployment-not-found' ||
    (await Bun.file(absentCutoverRoot).exists())
  ) {
    throw new Error('Packaged identity cutover preview is not read-only or typed');
  }
  const status = await callOutcome(['status', 'missing/process', '--json']);
  if (status.exitCode !== 2 || JSON.parse(status.stdout).status !== 'not-found') {
    throw new Error('Packaged apps positional routing or exit policy changed');
  }
  const logs = await callOutcome(['logs', 'missing/process', '-f', '--json']);
  const logOutcome = JSON.parse(logs.stdout);
  if (
    logs.exitCode !== 1 ||
    logOutcome.schema !== 'host-apps-log-slice/v1' ||
    logOutcome.status !== 'unavailable' ||
    logOutcome.reason !== 'target-unavailable'
  ) {
    throw new Error('Packaged apps alias routing or exit policy changed');
  }
}

/** The host install of the packed package, and the proof that its programs need nothing the consumer installed. */
async function smokeHostInstall(
  releaseRoot: string,
  hostRoot: string,
  runtimeOwnerSmoke:
    | Parameters<typeof runPackagedRuntimeOwnerSmoke>[0]['fixture']
    | undefined,
): Promise<void> {
  if (!runtimeOwnerSmoke)
    throw new Error('Packaged runtime owner smoke fixture was not prepared');
  const installed = await installHostApps(releaseRoot, hostRoot);
  await runPackagedRuntimeOwnerSmoke({
    fixture: runtimeOwnerSmoke,
    nodeBinary: installed.nodeReadService,
    cwd: releaseRoot,
  });
  const dependencyTree = path.join(releaseRoot, 'node_modules');
  const hiddenDependencyTree = path.join(releaseRoot, 'node_modules.packaged-smoke');
  await rename(dependencyTree, hiddenDependencyTree);
  try {
    await probeInstalledApps(releaseRoot, hostRoot, installed.executable);
  } finally {
    await rename(hiddenDependencyTree, dependencyTree);
  }
}

/** The consumer as a small committed repository, so the runner sees what a checkout is. */
async function commitConsumerFixture(consumerRoot: string): Promise<void> {
  await run({ command: 'git', args: ['init', '-b', 'main'], cwd: consumerRoot });
  await run({
    command: 'git',
    args: ['config', 'user.email', 'packaged-smoke@example.com'],
    cwd: consumerRoot,
  });
  await run({
    command: 'git',
    args: ['config', 'user.name', 'Packaged Smoke'],
    cwd: consumerRoot,
  });
  await run({ command: 'git', args: ['add', '.'], cwd: consumerRoot });
  await run({
    command: 'git',
    args: ['commit', '-m', 'packaged consumer fixture'],
    cwd: consumerRoot,
  });
}

/** An explicit interoperability probe, after the one-artifact runtime and declaration checks. */
async function probeWireInterop(releaseRoot: string, version: string): Promise<void> {
  await run({
    command: 'bun',
    args: [
      'add',
      '--exact',
      '--ignore-scripts',
      '--prefer-offline',
      `@stitchwire/client@${version}`,
    ],
    cwd: releaseRoot,
  });
  await writeFile(
    path.join(releaseRoot, 'wire-interop.ts'),
    [
      "import { createWireClient } from '@stitchwire/client';",
      "import { createRuntimeOwnerWireClient } from 'stitchdevkit/release';",
      "import { createNodeObservationWireDelivery } from 'stitchdevkit/release/read-only/wire-client';",
      "const client = createWireClient({ socketPath: '/unopened-packaged-smoke.sock' });",
      "void createRuntimeOwnerWireClient({ client, target: 'packaged-smoke' });",
      "void createNodeObservationWireDelivery({ client, target: 'packaged-smoke' });",
      'client.close();',
    ].join('\n'),
  );
  await run({
    command: 'bun',
    args: ['--no-install', 'wire-interop.ts'],
    cwd: releaseRoot,
  });
}

export async function runPackagedConsumerSmoke(input: {
  consumerRoot: string;
  outputRoot: string;
  version: string;
  /** Optional application StitchKit; the suite always supplies its own qualified dependency graph. */
  stitchkit?: string;
}): Promise<void> {
  const releaseRoot = path.join(input.consumerRoot, 'scripts', 'release');
  await mkdir(releaseRoot, { recursive: true });
  const archivePath = path.join(input.outputRoot, `stitchdevkit-${input.version}.tgz`);
  await assertPackedPackageContract({
    archivePath,
    expectedName: 'stitchdevkit',
    expectedVersion: input.version,
  });
  await runPackagedSingleArtifactSmoke({
    /* Inside the root the caller owns: a sibling outlived a smoke given a root of its own. */
    consumerRoot: path.join(input.consumerRoot, 'single-artifact'),
    archivePath,
  });
  await writeReleaseFixture(input, releaseRoot, archivePath);
  // This install has no separately installed Wire client.
  await runPackagedCliSmoke(releaseRoot);
  const releaseMetadata = await probePackedPackage(releaseRoot);
  /* A sibling, not a child, of the consumer: the node's service sockets under it must fit 103 bytes. */
  const hostRoot = path.join(path.dirname(input.consumerRoot), 'h');
  await withPackagedRuntimeOwnerSmoke(
    { hostRoot, releaseRoot },
    async (runtimeOwnerSmoke) => {
      assertPackedBinaries(releaseMetadata);
      await smokeHostInstall(releaseRoot, hostRoot, runtimeOwnerSmoke);
      /*
       * The node prefix installed for this run lives under the consumer, and it is
       * runtime state rather than consumer source: on Darwin it is the whole home
       * layout — measured at ~4000 files and 124 MB, including the live resident and
       * its three sockets. Indexing it put git in the way of a directory being
       * written underneath it, `git add .` was killed outright, and the fixture lost
       * its only purpose: a small committed consumer. On Linux it was merely cheap
       * enough not to notice.
       */
      await writeFile(path.join(input.consumerRoot, '.gitignore'), 'host-root/\n');
    },
  );
  await commitConsumerFixture(input.consumerRoot);
  const output = await run({
    command: 'bun',
    args: ['scripts/release/runner.ts'],
    cwd: input.consumerRoot,
  });
  if (!output.includes('"releaseProjectDefinable":true')) {
    throw new Error(`Packaged runner returned unexpected evidence: ${output}`);
  }
  await typecheckPackagedConsumer(releaseRoot);
  const wireVersion: unknown = releaseMetadata.dependencies?.['@stitchwire/client'];
  if (typeof wireVersion !== 'string')
    throw new Error('Packed release package does not declare its StitchWire client');
  await probeWireInterop(releaseRoot, wireVersion);
}
