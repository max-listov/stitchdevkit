import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertPackedPackageContract } from 'stitchdevkit';
import { runPackagedCliSmoke } from './packaged-cli-smoke.ts';
import {
  runSmokeCommand,
  runSmokeOutcome,
  smokeHostInstall,
} from './packaged-consumer-smoke-host.ts';
import { typecheckPackagedConsumer } from './packaged-consumer-typecheck.ts';
import { runPackagedSingleArtifactSmoke } from './packaged-release-without-quality.ts';
import { withPackagedRuntimeOwnerSmoke } from './packaged-runtime-owner-smoke.ts';

function runnerSource(): string {
  return `const NativeResponse = Response;
globalThis.Response = class Response extends NativeResponse {
  async bytes() { return this.arrayBuffer(); }
};
const binaryProbe = await new Response(new Uint8Array([1])).bytes();
if (!(binaryProbe instanceof ArrayBuffer)) {
  throw new Error('Packaged smoke did not install the alternate Response.bytes() shape');
}
const releaseEntry = await import('stitchdevkit/release');
const { runReleaseProjectCommand } = releaseEntry;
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
if (typeof runReleaseProjectCommand !== 'function') throw new Error('Packaged release entry has no project command runner');
if ('runDeployCli' in releaseEntry || 'runReleaseEngineCli' in releaseEntry) {
  throw new Error('Packaged release entry still exports removed legacy CLI entries');
}
const epochsEntry = await import('stitchdevkit/release/epochs');
if ('runEpochCli' in epochsEntry) {
  throw new Error('Packaged epochs entry still exports removed runEpochCli');
}
const { defineReleaseProject } = releaseEntry;
console.log(JSON.stringify({ releaseProjectDefinable: typeof defineReleaseProject === 'function' }));
`;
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
  await runSmokeCommand({
    command: 'bun',
    args: ['install', '--ignore-scripts', '--prefer-offline'],
    cwd: releaseRoot,
  });
}

/** The doctor script of the packed package reaches a diagnosis, and the package declares what it should. */
async function probePackedPackage(releaseRoot: string) {
  const doctor = await runSmokeOutcome({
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

/** The consumer as a small committed repository, so the runner sees what a checkout is. */
async function commitConsumerFixture(consumerRoot: string): Promise<void> {
  await runSmokeCommand({
    command: 'git',
    args: ['init', '-b', 'main'],
    cwd: consumerRoot,
  });
  await runSmokeCommand({
    command: 'git',
    args: ['config', 'user.email', 'packaged-smoke@example.com'],
    cwd: consumerRoot,
  });
  await runSmokeCommand({
    command: 'git',
    args: ['config', 'user.name', 'Packaged Smoke'],
    cwd: consumerRoot,
  });
  await runSmokeCommand({ command: 'git', args: ['add', '.'], cwd: consumerRoot });
  await runSmokeCommand({
    command: 'git',
    args: ['commit', '-m', 'packaged consumer fixture'],
    cwd: consumerRoot,
  });
}

/** An explicit interoperability probe, after the one-artifact runtime and declaration checks. */
async function probeWireInterop(releaseRoot: string, version: string): Promise<void> {
  await runSmokeCommand({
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
  await runSmokeCommand({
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
  const hostRoot = path.join(path.dirname(input.consumerRoot), 'h');
  const [, releaseMetadata] = await Promise.all([
    runPackagedSingleArtifactSmoke({
      /* Inside the root the caller owns: a sibling outlived a smoke given a root of its own. */
      consumerRoot: path.join(input.consumerRoot, 'single-artifact'),
      archivePath,
    }),
    (async () => {
      await writeReleaseFixture(input, releaseRoot, archivePath);
      // This install has no separately installed Wire client.
      const [, metadata] = await Promise.all([
        runPackagedCliSmoke(releaseRoot),
        probePackedPackage(releaseRoot),
      ]);
      await withPackagedRuntimeOwnerSmoke(
        { hostRoot, releaseRoot },
        async (runtimeOwnerSmoke) => {
          assertPackedBinaries(metadata);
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
      return metadata;
    })(),
  ]);
  await commitConsumerFixture(input.consumerRoot);
  const [output] = await Promise.all([
    runSmokeCommand({
      command: 'bun',
      args: ['scripts/release/runner.ts'],
      cwd: input.consumerRoot,
    }),
    typecheckPackagedConsumer(releaseRoot),
  ]);
  if (!output.includes('"releaseProjectDefinable":true')) {
    throw new Error(`Packaged runner returned unexpected evidence: ${output}`);
  }
  const wireVersion: unknown = releaseMetadata.dependencies?.['@stitchwire/client'];
  if (typeof wireVersion !== 'string')
    throw new Error('Packed release package does not declare its StitchWire client');
  await probeWireInterop(releaseRoot, wireVersion);
}
