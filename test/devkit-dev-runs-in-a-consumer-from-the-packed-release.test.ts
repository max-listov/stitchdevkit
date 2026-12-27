import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeNodeSettings } from '../packages/sdk/release/test/fixtures/node-settings.ts';
import { withCompilerSlot } from '../packages/sdk/src/compiler-admission.ts';
import { compilerThreadArguments } from '../packages/sdk/src/compiler-threads.ts';
import { settleTogether } from '../packages/sdk/src/settle-together.ts';
import { PACKAGED_CONSUMER_TYPESCRIPT } from '../scripts/packaged-consumer-typecheck.ts';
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
  relabelledArchive,
} from './fixtures/packed-consumer.ts';
import { packedNodeCommands } from './fixtures/packed-node-binary.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * `devkit dev` as a project meets it: the node's compiled binary (`devkit dev`, `devkit dev`) and
 * the project's own `node_modules/.bin/devkit-dev`, each run as a process in a project that
 * installed the packed release from a registry, with a `devkit.dev.ts` that imports
 * `stitchdevkit/release` the way a project's does. The declaration records which installation
 * answered its import, so a binary that evaluated it against its own bundled copy is told from one
 * that used the project's.
 */

const temp = temporaryRoots({ lifetime: 'file' });

const ExplainSchema = z.object({
  plan: z.object({
    id: z.string(),
    units: z.array(
      z.object({
        unit: z.string(),
        contents: z.string(),
        environmentFile: z.object({ contents: z.string() }),
      }),
    ),
  }),
});
const COMMAND_TIMEOUT_MS = 60_000;

let root = '';
let archive: PackedArchive;
let registry: PackageRegistry;
let shopConsumer = '';
let sameNode: Awaited<ReturnType<typeof packedNodeCommands>>;
let aheadNode: Awaited<ReturnType<typeof packedNodeCommands>>;
let samePolicy: Awaited<ReturnType<typeof nodeRoot>>;
let aheadPolicy: Awaited<ReturnType<typeof nodeRoot>>;

const DECLARATION = [
  "import { readFileSync, writeFileSync } from 'node:fs';",
  "import { resolve } from 'node:path';",
  "import { defineDevStand } from 'stitchdevkit/release/dev-stand';",
  "import { standSlug } from './packages/config/src/declaration';",
  "console.log('a declaration that prints while it is evaluated');",
  "writeFileSync(resolve(import.meta.dir, 'loaded-from.txt'), import.meta.resolve('stitchdevkit/release/dev-stand'));",
  "const port = /API_PORT=(\\d+)/.exec(readFileSync(resolve(import.meta.dir, '.env'), 'utf8'))?.[1];",
  'export default defineDevStand({',
  '  id: standSlug,',
  "  slice: 'dev-stands.slice',",
  "  envFile: '.env',",
  '  roles: [',
  '    {',
  "      id: 'api',",
  "      cwd: 'packages/api',",
  "      command: { executable: 'bun', args: ['--watch', 'src/index.ts'] },",
  "      environment: { NODE_ENV: 'development', PORT: port ?? 'unset' },",
  '      memoryMb: 512,',
  "      memoryPause: { mode: 'pausable', reason: 'dev api' },",
  '    },',
  '  ],',
  '});',
  '',
].join('\n');

/** A stand declaration as a project types it; `memoryMb` is the field the negative control breaks. */
const typedStand = (from: string, memoryMb: string) =>
  [
    `import { defineDevStand } from '${from}';`,
    'export const stand = defineDevStand({',
    "  id: 'shop',",
    '  roles: [',
    '    {',
    "      id: 'api',",
    "      cwd: 'packages/api',",
    "      command: { executable: 'bun', args: ['src/index.ts'] },",
    `      memoryMb: ${memoryMb},`,
    "      memoryPause: { mode: 'pausable', reason: 'dev api' },",
    '    },',
    '  ],',
    '});',
    '',
  ].join('\n');

/** What one strict `tsc` run over a consumer says: `file TScode` per error, sorted. */
async function consumerTypeErrors(consumer: string, resolution: 'bundler' | 'NodeNext') {
  const config = `tsconfig.${resolution}.json`;
  await writeFile(
    path.join(consumer, config),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: resolution === 'NodeNext' ? 'NodeNext' : 'ESNext',
        moduleResolution: resolution,
        lib: ['ES2023'],
        types: ['bun'],
        strict: true,
        skipLibCheck: false,
        noEmit: true,
      },
      include: ['stand.ts', 'wrong-field.ts', 'former-import.ts'],
    }),
  );
  const result = await withCompilerSlot(() =>
    runProcess(
      [
        consumerBin(consumer, 'tsc'),
        '-p',
        config,
        '--pretty',
        'false',
        ...compilerThreadArguments(),
      ],
      consumer,
      { timeoutMs: COMMAND_TIMEOUT_MS },
    ),
  );
  const errors = result.stdout
    .split('\n')
    .map((line) => /^(.+?)\(\d+,\d+\): error (TS\d+):/u.exec(line))
    .filter((match) => match !== null)
    .map((match) => `${match[1]} ${match[2]}`)
    .sort();
  return {
    exitCode: result.exitCode,
    errors,
    output: `${result.stdout}${result.stderr}`,
  };
}

/** A project pinned to `version`, laid out as a workspace with its stand declared at the root. */
async function project(name: string, version: string): Promise<string> {
  return installConsumer({
    directory: path.join(root, name),
    registry,
    files: {
      'package.json': JSON.stringify({
        name: 'shop',
        private: true,
        type: 'module',
        workspaces: ['packages/*'],
        devDependencies: { stitchdevkit: version },
      }),
      'packages/config/package.json': JSON.stringify({ name: '@shop/config' }),
      'packages/config/src/declaration.ts': "export const standSlug = 'shop';\n",
      'packages/api/package.json': JSON.stringify({ name: '@shop/api' }),
      'packages/api/src/index.ts': 'export {};\n',
      '.env': 'API_PORT=4310\n',
      'devkit.dev.ts': DECLARATION,
    },
  });
}

/**
 * The node's root, given the machine's stand defaults, and the whole environment a command runs
 * with there: the stand runs as the account running the test, named by the operating system.
 */
async function nodeRoot(directory: string): Promise<{
  directory: string;
  environment: Record<string, string>;
}> {
  await mkdir(path.join(directory, 'etc/stitchdevkit'), { recursive: true });
  const environment = await consumerEnvironment({
    home: await temp('devkit-dev-home-'),
    nodeRoot: directory,
  });
  const user = environment.USER;
  await writeNodeSettings(path.join(directory, 'etc/stitchdevkit'), {
    'stand-defaults': { user, ...(process.getuid?.() === 0 ? { allowRoot: true } : {}) },
  });
  return { directory, environment };
}

async function explain(
  argv: readonly [string, ...string[]],
  cwd: string,
  node: Awaited<ReturnType<typeof nodeRoot>>,
) {
  await rm(path.join(cwd, 'loaded-from.txt'), { force: true });
  const result = await runProcess([...argv, 'explain', '--json'], cwd, {
    environment: node.environment,
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  if (result.exitCode !== 0)
    throw new Error(
      `${argv.join(' ')} explain exited ${result.exitCode}\n${result.stderr}\n${result.stdout}`,
    );
  const { plan } = ExplainSchema.parse(parseJsonOutput(argv, result.stdout));
  return { plan, loadedFrom: await readFile(path.join(cwd, 'loaded-from.txt'), 'utf8') };
}

/** The node's commands are links to one binary in the generation directory of its version. */
async function expectInstalledGeneration(
  node: Awaited<ReturnType<typeof packedNodeCommands>>,
) {
  expect(path.basename(path.dirname(node.executable))).toBe(node.version);
  expect(await realpath(node.command('devkit'))).toBe(node.executable);
}

async function expectProjectPlan(
  answer: Awaited<ReturnType<typeof explain>>,
  projectRoot: string,
) {
  expect(answer.plan.id).toBe('shop');
  expect(answer.plan.units).toHaveLength(1);
  expect(answer.plan.units[0]?.environmentFile.contents).toContain('PORT="4310"');
  expect(answer.plan.units[0]?.contents).toContain(
    `WorkingDirectory=${path.join(projectRoot, 'packages/api')}`,
  );
  /* The declaration's import was answered by the project's installation, not the binary's. */
  const installed = await realpath(path.join(projectRoot, 'node_modules/stitchdevkit'));
  expect(Bun.fileURLToPath(answer.loadedFrom)).toBe(
    path.join(installed, 'release/src/dev-stand/index.js'),
  );
}

beforeAll(async () => {
  root = await realpath(await temp('devkit-dev-packed-'));
  archive = await packedDevkit(path.join(root, 'archives'));
  registry = await startPackageRegistry({ archives: [archive] });
  const [major, minor, patch] = archive.version.split('.').map(Number);
  const nodeVersion = `${major}.${minor}.${(patch ?? 0) + 1}`;
  [shopConsumer, sameNode, aheadNode] = await Promise.all([
    project('shop', archive.version),
    packedNodeCommands({
      archive,
      registry,
      root: path.join(root, 'node-same'),
    }),
    relabelledArchive(archive, nodeVersion, path.join(root, 'relabelled')).then(
      (nodeArchive) =>
        packedNodeCommands({
          archive: nodeArchive,
          registry,
          root: path.join(root, 'node-ahead'),
          ephemeralCache: true,
        }),
    ),
  ]);
  [samePolicy, aheadPolicy] = await Promise.all([
    nodeRoot(sameNode.nodeRoot),
    nodeRoot(aheadNode.nodeRoot),
  ]);
}, 300_000);

afterAll(() => registry?.close());

describe('devkit dev from the packed release in a consumer', () => {
  test('the node binary, `devkit dev` and the project bin each explain the stand the project declares', async () => {
    try {
      await expectInstalledGeneration(sameNode);
      await expectProjectPlan(
        await explain([sameNode.command('devkit'), 'dev'], shopConsumer, samePolicy),
        shopConsumer,
      );
      await expectProjectPlan(
        await explain(
          [consumerBin(shopConsumer, 'devkit'), 'dev'],
          shopConsumer,
          samePolicy,
        ),
        shopConsumer,
      );
    } finally {
      await rm(path.join(root, 'node-same'), { recursive: true, force: true });
    }
  }, 300_000);

  test('a node binary of another version explains a project pinned to its own version', async () => {
    try {
      await expectInstalledGeneration(aheadNode);
      await expectProjectPlan(
        await explain([aheadNode.command('devkit'), 'dev'], shopConsumer, aheadPolicy),
        shopConsumer,
      );
    } finally {
      await settleTogether([
        rm(path.join(root, 'node-ahead'), { recursive: true, force: true }),
        rm(path.join(root, 'relabelled'), { recursive: true, force: true }),
      ]);
    }
  }, 300_000);

  test('a declaration types against the packed `stitchdevkit/release/dev-stand` under Bundler and NodeNext, and the former import does not', async () => {
    const typedConsumer = await installConsumer({
      directory: path.join(root, 'typed'),
      registry,
      files: {
        'package.json': JSON.stringify({
          name: 'shop',
          private: true,
          type: 'module',
          devDependencies: {
            stitchdevkit: archive.version,
            ...PACKAGED_CONSUMER_TYPESCRIPT,
          },
        }),
        'stand.ts': typedStand('stitchdevkit/release/dev-stand', '512'),
        'wrong-field.ts': typedStand('stitchdevkit/release/dev-stand', "'512'"),
        'former-import.ts': typedStand('stitchdevkit/release', '512'),
      },
    });
    const resolutions: readonly ('bundler' | 'NodeNext')[] = ['bundler', 'NodeNext'];
    const checks = await settleTogether(
      resolutions.map(async (resolution) => ({
        resolution,
        checked: await consumerTypeErrors(typedConsumer, resolution),
      })),
    );
    for (const { resolution, checked } of checks) {
      /* The declaration compiles with the package's own declarations checked (`skipLibCheck: false`);
       * the wrong field and the import from the release root are each refused, and nothing else is. */
      expect(checked.errors, `${resolution}\n${checked.output}`).toEqual([
        'former-import.ts TS2305',
        'wrong-field.ts TS2322',
      ]);
      expect([1, 2], resolution).toContain(checked.exitCode);
    }
  }, 300_000);
});
