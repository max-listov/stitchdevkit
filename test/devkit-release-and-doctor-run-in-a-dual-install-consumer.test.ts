import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { commit, git } from './fixtures/git.ts';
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
  parseJsonOutput,
} from './fixtures/packed-consumer.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * `devkit-release` and `devkit-doctor` as a project meets them: the packed release installed from a
 * registry twice, at the project root and beside the release declaration that imports
 * `stitchdevkit/release` (a monorepo that installs its release engine apart from the application),
 * with no runner file of its own. Every command is the project's `node_modules/.bin` entry, run as
 * a process in the project the way its package scripts run it.
 */

const temp = temporaryRoots({ lifetime: 'file' });

const DoctorReportSchema = z.object({
  state: z.string(),
  ready: z.boolean(),
  checks: z.array(
    z
      .object({ id: z.string(), status: z.string(), blocking: z.boolean().optional() })
      .loose(),
  ),
});
const COMMAND_TIMEOUT_MS = 180_000;
/** Every check doctor reports for this legacy dual-install project, in its order. */
const DOCTOR_CHECKS: ReadonlyArray<readonly [string, 'passed' | 'warning']> = [
  ['installed-release', 'passed'],
  ['managed-packages', 'passed'],
  ['previous-release-pins', 'passed'],
  ['sdk-dependencies', 'passed'],
  ['quality-gate', 'passed'],
  ['quality-passport', 'passed'],
  ['shadowed-node-commands', 'passed'],
  ['stitchkit-installations', 'passed'],
  ['lockfiles', 'passed'],
  ['verification-command', 'passed'],
  ['release-observation', 'passed'],
  ['runtime-manifest', 'passed'],
  ['host-apps-registration', 'passed'],
  ['availability-measurement', 'passed'],
  ['nextjs-runtime-contract', 'passed'],
  ['release-build-scripts', 'passed'],
  ['declaration-layout-migration', 'warning'],
  ['owner-file', 'passed'],
  ['attestation-untracked', 'passed'],
  ['layout', 'passed'],
];

let root = '';
let archive: PackedArchive;
let registry: PackageRegistry;
let consumer = '';
let environment: Record<string, string> = {};

const ROOT_SCRIPTS = {
  check: 'bun scripts/record-step.ts check',
  test: 'bun scripts/record-step.ts test',
  build: 'bun scripts/record-step.ts build',
  'quality:check': 'bun -e 0',
  gate: 'bun run check && bun run test',
  'release:prepare': 'bun -e 0',
  'release:check': 'bun run release:prepare && devkit release check',
  deploy: 'bun run release:prepare && devkit release deploy',
  'devkit:verify': 'devkit verify --gate .',
};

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
  "    candidate: { identityFiles: ['bun.lock', 'scripts/release/bun.lock'] },",
  "    productReleaseNotApplicable: 'fixture without product version',",
  "    availabilityMeasurementNotApplicable: 'fixture without public probe',",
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

function rootManifest(scripts: Record<string, string>): string {
  return `${JSON.stringify(
    {
      name: 'shop',
      version: '1.0.0',
      private: true,
      type: 'module',
      packageManager: `bun@${Bun.version}`,
      scripts,
      devDependencies: { stitchdevkit: archive.version },
    },
    null,
    2,
  )}\n`;
}

/** Where the project's check, test and build scripts record that they ran, outside the project. */
function steps(): string {
  return path.join(root, 'steps.log');
}

async function inConsumer(argv: readonly [string, ...string[]]) {
  return runProcess(argv, consumer, { environment, timeoutMs: COMMAND_TIMEOUT_MS });
}

async function doctor() {
  const result = await inConsumer([
    consumerBin(consumer, 'devkit'),
    'doctor',
    '.',
    '--json',
  ]);
  return {
    exitCode: result.exitCode,
    report: DoctorReportSchema.parse(parseJsonOutput(['devkit-doctor'], result.stdout)),
  };
}

beforeAll(async () => {
  root = await realpath(await temp('devkit-release-packed-'));
  archive = await packedDevkit(path.join(root, 'archives'));
  registry = await startPackageRegistry({ archives: [archive] });
  environment = await consumerEnvironment({
    home: await temp('devkit-release-home-'),
    nodeRoot: await temp('devkit-release-node-'),
    ownerTimeZone: 'UTC',
  });
  consumer = await installConsumer({
    directory: path.join(root, 'shop'),
    registry,
    installRoots: ['.', 'scripts/release'],
    files: {
      'package.json': rootManifest(ROOT_SCRIPTS),
      'scripts/release/package.json': JSON.stringify({
        name: 'shop-release',
        private: true,
        type: 'module',
        dependencies: { stitchdevkit: archive.version },
      }),
      'scripts/release/project-config.ts': DECLARATION,
      'scripts/record-step.ts': [
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(steps())}, \`\${process.argv[2]}\\n\`);`,
        '',
      ].join('\n'),
      '.gitignore': 'node_modules/\n.devkit/gates.json\n.release-artifacts/\n.next/\n',
      'src/index.ts': 'export const ok = true;\n',
      '.devkit/gate.json': JSON.stringify({
        schemaVersion: 1,
        commands: ['bun run check'],
        impact: { excludedPaths: [] },
        attestationPath: '.devkit/gates.json',
      }),
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { project: 'shop', repositoryId: 'example/shop' },
        domain: {
          sites: [
            {
              domain: 'shop.example.invalid',
              environment: 'production',
              target: 'storefront',
              port: 3000,
            },
          ],
        },
      }),
    },
  });
  await git(consumer, 'init', '-b', 'main');
  await git(consumer, 'add', '-A');
  await commit(consumer, 'init');
}, 300_000);

afterAll(() => registry?.close());

describe('devkit-release and devkit-doctor from the packed release in a dual-install project', () => {
  test('devkit-release explain and the release:check script run from the declaration alone', async () => {
    const explained = await inConsumer([
      consumerBin(consumer, 'devkit'),
      'release',
      'explain',
    ]);
    expect(explained.stderr).not.toContain('error:');
    expect(explained.exitCode).toBe(0);
    expect(explained.stdout).toContain('storefront');

    await writeFile(steps(), '');
    const checked = await inConsumer(['bun', 'run', 'release:check']);
    if (checked.exitCode !== 0)
      throw new Error(
        `release:check exited ${checked.exitCode}\n${checked.stderr}\n${checked.stdout}`,
      );
    expect(checked.stdout).toContain('✓ local release check');
    /* Each declared gate and build ran once: no preset command beside the role's own. */
    expect((await readFile(steps(), 'utf8')).split('\n').filter(Boolean).sort()).toEqual([
      'build',
      'check',
      'test',
    ]);
  }, 300_000);

  test('devkit-doctor finds the verified project ready, and refuses a leftover runner file', async () => {
    const verified = await inConsumer(['bun', 'run', 'devkit:verify']);
    if (verified.exitCode !== 0)
      throw new Error(
        `devkit:verify exited ${verified.exitCode}\n${verified.stderr}\n${verified.stdout}`,
      );
    const ready = await doctor();
    expect({
      state: ready.report.state,
      ready: ready.report.ready,
      checks: ready.report.checks.map((check) => [check.id, check.status]),
    }).toEqual({
      state: 'verified',
      ready: true,
      checks: DOCTOR_CHECKS.map(([id, status]) => [id, status]),
    });
    expect(ready.exitCode).toBe(0);

    const runner = path.join(consumer, 'scripts/release/runner.ts');
    await writeFile(runner, '// a runner file left beside the declaration\n');
    try {
      const refused = await doctor();
      expect(refused.report.ready).toBe(false);
      expect(refused.report.checks).toContainEqual(
        expect.objectContaining({
          id: 'layout-release-engine-partial',
          status: 'failed',
          blocking: true,
        }),
      );
    } finally {
      await rm(runner);
    }
  }, 300_000);
});
