import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFile, realpath, writeFile } from 'node:fs/promises';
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
 * A project declared in `devkit.config.ts` alone, as a consumer has it: the packed release
 * installed from a registry, `export default defineApp(...)` imported from `stitchdevkit/release`,
 * and nothing else of DevKit's in the repository. `devkit-release` and `devkit-doctor` are the
 * project's `node_modules/.bin` entries, run as processes in the project.
 */

const temp = temporaryRoots({ lifetime: 'file' });
const COMMAND_TIMEOUT_MS = 180_000;

const DECLARATION = [
  "import { bunApi, bunWorker, defineApp } from 'stitchdevkit/app';",
  'export default defineApp({',
  "  id: 'shop',",
  "  roles: { api: bunApi({ entry: 'dist/api.js' }), jobs: bunWorker({ entry: 'dist/jobs.js' }) },",
  '});',
  '',
].join('\n');

const DoctorReportSchema = z.object({
  checks: z.array(
    z
      .object({ id: z.string(), status: z.string(), detail: z.string().optional() })
      .loose(),
  ),
});

let root = '';
let archive: PackedArchive;
let registry: PackageRegistry;
let consumer = '';
let environment: Record<string, string> = {};

/** Where the project's scripts record that they ran, outside the project. */
function steps(): string {
  return path.join(root, 'steps.log');
}

async function inConsumer(argv: readonly [string, ...string[]]) {
  return runProcess(argv, consumer, { environment, timeoutMs: COMMAND_TIMEOUT_MS });
}

beforeAll(async () => {
  root = await realpath(await temp('short-declaration-packed-'));
  archive = await packedDevkit(path.join(root, 'archives'));
  registry = await startPackageRegistry({ archives: [archive] });
  environment = await consumerEnvironment({
    home: await temp('short-declaration-home-'),
    nodeRoot: await temp('short-declaration-node-'),
    ownerTimeZone: 'UTC',
    extra: { NPM_CONFIG_REGISTRY: `${registry.url}/` },
  });
  const record = (step: string) => `bun scripts/record-step.ts ${step}`;
  consumer = await installConsumer({
    directory: path.join(root, 'shop'),
    registry,
    files: {
      'package.json': `${JSON.stringify(
        {
          name: 'shop',
          version: '2026.12.09.1',
          private: true,
          type: 'module',
          packageManager: `bun@${Bun.version}`,
          release: {
            kind: 'minor',
            audience: ['operators'],
            migration: '',
          },
          scripts: {
            check: record('check'),
            test: record('test'),
            build: record('build'),
          },
          devDependencies: { stitchdevkit: archive.version },
        },
        null,
        2,
      )}\n`,
      'devkit.config.ts': DECLARATION,
      'CHANGELOG.md': [
        '# Changelog',
        '',
        '## 2026.12.09.1 — 2026-12-09',
        '',
        'Initial packed short declaration release with API and worker roles.',
        '',
        '### Added',
        '',
        '- Short root declaration in devkit.config.ts.',
        '',
      ].join('\n'),
      'scripts/record-step.ts': [
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(steps())}, \`\${process.argv[2]}\\n\`);`,
        '',
      ].join('\n'),
      '.gitignore': 'node_modules/\n.devkit/\n.release-artifacts/\n',
      'src/index.ts': 'export const ok = true;\n',
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { project: 'shop', repositoryId: 'example/shop' },
        domain: {
          sites: [
            { domain: 'shop.example.invalid', environment: 'production', target: 'api' },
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

describe('a project declared in devkit.config.ts alone, from the packed release', () => {
  test('devkit-release explain reads it, and devkit-release check runs the gates and the build it derived, once each', async () => {
    const explained = await inConsumer([
      consumerBin(consumer, 'devkit'),
      'release',
      'explain',
    ]);
    if (explained.exitCode !== 0)
      throw new Error(`explain exited ${explained.exitCode}\n${explained.stderr}`);
    const explainedJson = JSON.parse(explained.stdout);
    expect(explainedJson).toMatchObject({
      id: 'shop',
      environmentNames: { ports: ['PORT'] },
      nodeFacts: { resolvedOn: 'node' },
      productRelease: {
        target: 'production',
        unit: {
          id: 'shop',
          kind: 'application',
          versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
        },
      },
      runtimeManifest: {
        routes: [
          {
            id: 'api',
            targetId: 'api',
            logging: {
              owner: 'node-owned',
              ordinary: { errorLevel: 'warn' },
              security: 'node-owned',
            },
          },
        ],
      },
    });
    expect(explainedJson.availabilityMeasurement).toBeDefined();
    expect(explainedJson.processes[0]?.logs).toEqual({
      out: 'logs/api-out.log',
      error: 'logs/api-error.log',
      combined: 'logs/api.log',
    });

    await writeFile(steps(), '');
    const checked = await inConsumer([
      consumerBin(consumer, 'devkit'),
      'release',
      'check',
    ]);
    if (checked.exitCode !== 0)
      throw new Error(
        `devkit-release check exited ${checked.exitCode}\n${checked.stderr}\n${checked.stdout}`,
      );
    expect((await readFile(steps(), 'utf8')).split('\n').filter(Boolean).sort()).toEqual([
      'build',
      'check',
      'test',
    ]);
  }, 300_000);

  test('devkit-doctor reads the same declaration as a release project', async () => {
    const result = await inConsumer([
      consumerBin(consumer, 'devkit'),
      'doctor',
      '.',
      '--json',
    ]);
    const report = DoctorReportSchema.parse(
      parseJsonOutput(['devkit-doctor'], result.stdout),
    );
    const byId = new Map(report.checks.map((check) => [check.id, check]));
    expect(byId.get('runtime-manifest')).toMatchObject({ status: 'passed' });
    expect(byId.get('release-engine')).toBeUndefined();
    expect(report.checks.some((check) => check.detail?.includes('does not load'))).toBe(
      false,
    );
  }, 300_000);
});
