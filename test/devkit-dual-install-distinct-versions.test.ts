import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import {
  type PackageRegistry,
  type PackedArchive,
  startPackageRegistry,
} from './fixtures/package-registry.ts';
import {
  consumerBin,
  consumerEnvironment,
  installConsumer,
  packedDevkit,
} from './fixtures/packed-consumer.ts';
import { packedNodeCommands } from './fixtures/packed-node-binary.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * True dual-install proof across TWO genuinely distinct packed releases:
 * - Archive A (`versionA`, marker `host-A`): compiled into the external host `devkit` binary.
 * - Archive B (`versionB`, marker `consumer-B`): installed in the consumer's `node_modules`.
 *
 * Unlike version-only relabelling, each archive carries distinct executable JavaScript inside its
 * CLI modules so every invocation proves by runtime output which archive's code actually executed:
 * (a) inside Consumer B, the external host binary A delegates and executes Consumer B's code;
 * (b) outside Consumer B, the exact same external host binary A executes Host A's own code;
 * (c) in a mismatched monorepo dual-install (root = A, scripts/release = B), root refuses
 *     fail-closed naming both versions instead of crossing versions silently.
 */

const temp = temporaryRoots({ lifetime: 'file' });
const testTemp = temporaryRoots();
const COMMAND_TIMEOUT_MS = 180_000;

interface MarkedArchive extends PackedArchive {
  marker: string;
}

const DECLARATION = [
  "import path from 'node:path';",
  "import { defineManagedApplicationRelease, defineReleaseDeployConfig, nextAppRole } from 'stitchdevkit/release';",
  "const projectRoot = path.resolve(import.meta.dir, '../..');",
  'const managed = defineManagedApplicationRelease({',
  '  application: {',
  "    id: 'shop',",
  "    scripts: { check: 'check', test: 'test' },",
  '    resourceBudget: { memoryMb: 256, cpuPercent: 100 },',
  "    roles: [nextAppRole({ id: 'storefront', portEnvironmentName: 'PORT' })],",
  "    runtime: { launcher: '/usr/local/bin/bun', user: 'shop', group: 'shop' },",
  "    routes: [{ id: 'web', targetId: 'storefront', tls: { owner: 'none' } }],",
  '  },',
  '  project: {',
  "    branch: 'main',",
  "    stateDirectories: ['logs', 'runtime'],",
  "    candidate: { identityFiles: ['bun.lock'] },",
  "    productReleaseNotApplicable: 'dual-install distinct-version fixture',",
  "    availabilityMeasurementNotApplicable: 'dual-install distinct-version fixture',",
  "    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\\\bReferenceError\\\\b'] },",
  "    commands: { install: { executable: 'bun', args: ['-e', '0'] } },",
  '  },',
  '  readiness: { verify: async () => undefined },',
  '});',
  'export const releaseDeployConfig = defineReleaseDeployConfig({',
  '  project: managed.project,',
  '  projectRoot,',
  "  artifactRoot: path.join(projectRoot, '.release-artifacts'),",
  "  runnerEntrypoint: path.join(import.meta.dir, 'runner.ts'),",
  '  componentGraph: managed.componentGraph,',
  "  transport: { default: 'direct' },",
  '});',
  '',
].join('\n');

function patchOnce(
  source: string,
  anchor: string,
  injection: string,
  label: string,
): string {
  const first = source.indexOf(anchor);
  if (first === -1) {
    throw new Error(`expected anchor not found in ${label}: ${anchor}`);
  }
  return `${source.slice(0, first)}${injection}${source.slice(first)}`;
}

async function buildMarkedArchive(input: {
  base: PackedArchive;
  version: string;
  markerTag: string;
  directory: string;
}): Promise<MarkedArchive> {
  const marker = `[devkit-code-origin:${input.markerTag}:${input.version}]`;
  const unpacked = path.join(input.directory, `unpacked-${input.markerTag}`);
  await mkdir(unpacked, { recursive: true });
  await requireProcess(['tar', '-xzf', input.base.archivePath, '-C', unpacked], unpacked);

  const manifestFile = path.join(unpacked, 'package/package.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  await writeFile(
    manifestFile,
    `${JSON.stringify({ ...manifest, version: input.version }, null, 2)}\n`,
  );

  const emitLine = `process.stderr.write(${JSON.stringify(`${marker}\n`)});\n`;
  const runnerCliPath = path.join(
    unpacked,
    'package/release/src/runner/release-runner-cli.js',
  );
  await writeFile(
    runnerCliPath,
    patchOnce(
      await readFile(runnerCliPath, 'utf8'),
      'const previousExitCode = process.exitCode;',
      emitLine,
      'release-runner-cli.js',
    ),
  );

  const envCliPath = path.join(unpacked, 'package/release/src/cli/env.js');
  await writeFile(
    envCliPath,
    patchOnce(
      await readFile(envCliPath, 'utf8'),
      'const write = input.write ?? console.log;',
      emitLine,
      'cli/env.js',
    ),
  );

  const archivePath = path.join(
    input.directory,
    `${input.base.name}-${input.version}.tgz`,
  );
  await requireProcess(['tar', '-czf', archivePath, '-C', unpacked, 'package'], unpacked);
  await rm(unpacked, { recursive: true, force: true });
  return {
    archivePath,
    name: input.base.name,
    version: input.version,
    marker,
  };
}

let archiveA: MarkedArchive;
let archiveB: MarkedArchive;
let registry: PackageRegistry;
let hostNodeA: Awaited<ReturnType<typeof packedNodeCommands>>;
let outsideDir = '';
let environment: Record<string, string> = {};

beforeAll(async () => {
  const root = await realpath(await temp('devkit-dual-distinct-'));
  const base = await packedDevkit(path.join(root, 'base-archive'));
  const [major, minor, patch] = base.version.split('.').map(Number);
  const versionA = `${major}.${minor}.${(patch ?? 0) + 1}`;
  const versionB = `${major}.${minor}.${(patch ?? 0) + 2}`;

  archiveA = await buildMarkedArchive({
    base,
    version: versionA,
    markerTag: 'host-A',
    directory: path.join(root, 'archives-a'),
  });
  archiveB = await buildMarkedArchive({
    base,
    version: versionB,
    markerTag: 'consumer-B',
    directory: path.join(root, 'archives-b'),
  });

  expect(archiveA.version).not.toBe(archiveB.version);
  expect(await fileSha256(archiveA.archivePath)).not.toBe(
    await fileSha256(archiveB.archivePath),
  );

  registry = await startPackageRegistry({ archives: [archiveA, archiveB] });
  hostNodeA = await packedNodeCommands({
    archive: archiveA,
    registry,
    root: path.join(root, 'host-node-a'),
    ephemeralCache: true,
  });

  outsideDir = path.join(root, 'outside');
  await mkdir(outsideDir, { recursive: true });
  await writeFile(path.join(outsideDir, 'outside.env'), 'HOST_KEY=value-a\n');

  environment = await consumerEnvironment({
    home: await temp('devkit-dual-distinct-home-'),
    nodeRoot: hostNodeA.nodeRoot,
    ownerTimeZone: 'UTC',
  });
}, 300_000);

afterAll(() => registry?.close());

describe('true dual-install across two genuinely distinct packed versions', () => {
  test('external compiled host devkit (version A) delegates inside Consumer B to Consumer B code, and runs Host A code outside any consumer', async () => {
    const consumerB = await installConsumer({
      directory: path.join(
        await realpath(await testTemp('devkit-dual-b-')),
        'consumer-b',
      ),
      registry,
      installRoots: ['.', 'scripts/release'],
      files: {
        'package.json': `${JSON.stringify(
          {
            name: 'shop',
            version: '1.0.0',
            private: true,
            type: 'module',
            scripts: { check: 'bun -e 0', test: 'bun -e 0' },
            devDependencies: { stitchdevkit: archiveB.version },
          },
          null,
          2,
        )}\n`,
        'scripts/release/package.json': `${JSON.stringify(
          {
            name: 'shop-release',
            private: true,
            type: 'module',
            dependencies: { stitchdevkit: archiveB.version },
          },
          null,
          2,
        )}\n`,
        'scripts/release/project-config.ts': DECLARATION,
        'standalone.env': 'SHOP_KEY=value-b\n',
      },
    });
    const hostDevkit = hostNodeA.command('devkit');

    /* Verify the two installations report distinct versions. */
    const hostVersion = await runProcess([hostDevkit, '--version'], outsideDir, {
      environment,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    expect(hostVersion.exitCode, hostVersion.stderr).toBe(0);
    expect(hostVersion.stdout).toContain(archiveA.version);
    expect(hostVersion.stdout).not.toContain(archiveB.version);

    const consumerVersion = await runProcess(
      [consumerBin(consumerB, 'devkit'), '--version'],
      consumerB,
      { environment, timeoutMs: COMMAND_TIMEOUT_MS },
    );
    expect(consumerVersion.exitCode, consumerVersion.stderr).toBe(0);
    expect(consumerVersion.stdout).toContain(archiveB.version);
    expect(consumerVersion.stdout).not.toContain(archiveA.version);

    /* (a) Inside Consumer B: host binary A delegates and executes Archive B code. */
    const releaseExplain = await runProcess(
      [hostDevkit, 'release', 'explain'],
      consumerB,
      { environment, timeoutMs: COMMAND_TIMEOUT_MS },
    );
    expect(
      releaseExplain.exitCode,
      `delegated release explain failed:\n${releaseExplain.stderr}\n${releaseExplain.stdout}`,
    ).toBe(0);
    expect(releaseExplain.stdout).toContain('storefront');
    expect(releaseExplain.stderr).toContain(archiveB.marker);
    expect(releaseExplain.stderr).not.toContain(archiveA.marker);

    const topExplain = await runProcess([hostDevkit, 'explain'], consumerB, {
      environment,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    expect(topExplain.exitCode, topExplain.stderr).toBe(0);
    expect(topExplain.stdout).toContain('storefront');
    expect(topExplain.stderr).toContain(archiveB.marker);
    expect(topExplain.stderr).not.toContain(archiveA.marker);

    const delegatedEnv = await runProcess(
      [
        hostDevkit,
        'env',
        'list',
        '--file',
        path.join(consumerB, 'standalone.env'),
        '--json',
      ],
      consumerB,
      { environment, timeoutMs: COMMAND_TIMEOUT_MS },
    );
    expect(delegatedEnv.exitCode, delegatedEnv.stderr).toBe(0);
    expect(delegatedEnv.stdout).toContain('SHOP_KEY');
    expect(delegatedEnv.stderr).toContain(archiveB.marker);
    expect(delegatedEnv.stderr).not.toContain(archiveA.marker);

    /* (b) Negative control: the exact same external host binary A outside any consumer runs Archive A code. */
    const outsideEnv = await runProcess(
      [
        hostDevkit,
        'env',
        'list',
        '--file',
        path.join(outsideDir, 'outside.env'),
        '--json',
      ],
      outsideDir,
      { environment, timeoutMs: COMMAND_TIMEOUT_MS },
    );
    expect(outsideEnv.exitCode, outsideEnv.stderr).toBe(0);
    expect(outsideEnv.stdout).toContain('HOST_KEY');
    expect(outsideEnv.stderr).toContain(archiveA.marker);
    expect(outsideEnv.stderr).not.toContain(archiveB.marker);

    const outsideExplain = await runProcess(
      [hostDevkit, 'release', 'explain'],
      outsideDir,
      { environment, timeoutMs: COMMAND_TIMEOUT_MS },
    );
    expect(outsideExplain.exitCode).toBe(1);
    expect(outsideExplain.stderr).toContain('release-declaration-missing');
    expect(outsideExplain.stderr).toContain(archiveA.marker);
    expect(outsideExplain.stderr).not.toContain(archiveB.marker);
  }, 300_000);

  test('mismatched monorepo dual-install (root = version A, scripts/release = version B) fails closed naming both versions', async () => {
    const mismatched = await installConsumer({
      directory: path.join(
        await realpath(await testTemp('devkit-dual-mismatch-')),
        'consumer-mismatched',
      ),
      registry,
      installRoots: ['.', 'scripts/release'],
      files: {
        'package.json': `${JSON.stringify(
          {
            name: 'shop-mismatch',
            version: '1.0.0',
            private: true,
            type: 'module',
            scripts: { check: 'bun -e 0', test: 'bun -e 0' },
            devDependencies: { stitchdevkit: archiveA.version },
          },
          null,
          2,
        )}\n`,
        'scripts/release/package.json': `${JSON.stringify(
          {
            name: 'shop-mismatch-release',
            private: true,
            type: 'module',
            dependencies: { stitchdevkit: archiveB.version },
          },
          null,
          2,
        )}\n`,
        'scripts/release/project-config.ts': DECLARATION,
      },
    });

    const refused = await runProcess(
      [consumerBin(mismatched, 'devkit'), 'release', 'explain'],
      mismatched,
      { environment, timeoutMs: COMMAND_TIMEOUT_MS },
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('release-runner-devkit-mismatch');
    expect(refused.stderr).toContain(archiveB.version);
    expect(refused.stderr).toContain(archiveA.version);
    expect(refused.stderr).toContain(archiveA.marker);
    expect(refused.stderr).not.toContain(archiveB.marker);
  }, 300_000);
});
