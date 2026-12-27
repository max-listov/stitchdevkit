import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { loadDevStandDeclaration } from '../src/dev-stand/discover.ts';
import { resolveBunForDeclarationLoader } from '../src/dev-stand/subprocess-loader.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import {
  expectRefusalCode,
  SHARED_NON_SHELL_EXECUTABLE,
} from './fixtures/dev-stand-launcher-host.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();
const RELEASE_SRC_ROOT = path.resolve(import.meta.dir, '../src');
const MULTICALL_ENTRY = path.resolve(
  import.meta.dir,
  '../src/node/commands/multicall-cli.ts',
);

async function createRepoWithNodeModulesImports(
  root: string,
  options?: { installedDevkitVersion?: string },
): Promise<string> {
  const repoDir = path.join(root, 'workspace-app');
  await mkdir(path.join(repoDir, 'node_modules/fixture-env-parser'), { recursive: true });
  await mkdir(path.join(repoDir, 'node_modules/stitchdevkit'), { recursive: true });
  await mkdir(path.join(repoDir, 'packages/config/src'), { recursive: true });

  await writeFile(
    path.join(repoDir, 'node_modules/fixture-env-parser/package.json'),
    JSON.stringify({
      name: 'fixture-env-parser',
      version: '1.0.0',
      type: 'module',
      exports: './index.js',
    }),
  );
  await writeFile(
    path.join(repoDir, 'node_modules/fixture-env-parser/index.js'),
    'export function parseSimpleEnv(text) {\n' +
      '  const out = {};\n' +
      '  for (const line of text.split(/\\r?\\n/)) {\n' +
      '    const idx = line.indexOf("=");\n' +
      '    if (idx > 0) out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();\n' +
      '  }\n' +
      '  return out;\n' +
      '}\n',
  );
  await writeFile(
    path.join(repoDir, 'node_modules/stitchdevkit/package.json'),
    JSON.stringify({
      name: 'stitchdevkit',
      version: options?.installedDevkitVersion ?? '0.308.0',
    }),
  );
  await writeFile(path.join(repoDir, '.env'), 'API_PORT=4310\n');
  await writeFile(
    path.join(repoDir, 'packages/config/src/declaration.ts'),
    "export const standSlug = 'compiled-workspace-demo';\n",
  );
  await writeFile(
    path.join(repoDir, 'devkit.dev.ts'),
    [
      "import { readFileSync } from 'node:fs';",
      "import { resolve } from 'node:path';",
      "import { parseSimpleEnv } from 'fixture-env-parser';",
      "import { standSlug } from './packages/config/src/declaration';",
      "console.log('noisy stdout during declaration evaluation');",
      "const env = parseSimpleEnv(readFileSync(resolve(import.meta.dir, '.env'), 'utf8'));",
      'export default {',
      '  id: standSlug,',
      "  slice: 'dev-stands.slice',",
      "  envFile: '.env',",
      '  roles: [',
      '    {',
      "      id: 'api',",
      "      cwd: '.',",
      "      command: { executable: 'bun', args: ['--watch', 'src/index.ts'] },",
      "      environment: { NODE_ENV: 'development', PORT: env.API_PORT ?? '4000' },",
      '      memoryMb: 512,',
      "      memoryPause: { mode: 'pausable', reason: 'dev api' },",
      '    },',
      '  ],',
      '};',
      '',
    ].join('\n'),
  );
  return repoDir;
}

describe('compiled host surface devkit.dev.ts subprocess loader', () => {
  test('the declaration loader resolves repository node_modules packages, extensionless TS imports, and ignores config stdout', async () => {
    const root = await tempRoot('dev-stand-subproc-ok-');
    const repoDir = await createRepoWithNodeModulesImports(root);

    const loaded = await loadDevStandDeclaration({
      cwd: repoDir,
      hostSurface: true,
      policyDir: path.join(root, 'empty-policy'),
    });

    expect(loaded.declaration.id).toBe('compiled-workspace-demo');
    expect(loaded.declaration.roles).toHaveLength(1);
    expect(loaded.declaration.roles[0]?.environment?.PORT).toBe('4310');
  });

  test('the declaration loader returns a declaration that leaves a live handle open', async () => {
    const root = await tempRoot('dev-stand-subproc-handle-');
    await writeFile(
      path.join(root, 'devkit.dev.ts'),
      [
        "import { createServer } from 'node:net';",
        '/* A handle a declaration opens while it is evaluated, such as a client of a local service. */',
        "createServer().listen(0, '127.0.0.1');",
        'export default {',
        "  id: 'handle-demo',",
        "  slice: 'dev-stands.slice',",
        "  roles: [{ id: 'api', cwd: '.', command: { executable: 'bun', args: ['src/index.ts'] }, memoryMb: 128, memoryPause: { mode: 'keep', reason: 'dev api' } }],",
        '};',
        '',
      ].join('\n'),
    );
    const loaded = await loadDevStandDeclaration({
      cwd: root,
      hostSurface: true,
      policyDir: path.join(root, 'empty-policy'),
    });
    expect(loaded.declaration.id).toBe('handle-demo');
  });

  test('the declaration loader preserves cross-realm DevStandRunnerRefusal codes, version hints, and load failures', async () => {
    const root = await tempRoot('dev-stand-subproc-errors-');
    const policyDir = path.join(root, 'empty-policy');

    const refusalRepo = path.join(root, 'refusal-repo');
    await mkdir(refusalRepo, { recursive: true });
    await writeFile(
      path.join(refusalRepo, 'devkit.dev.ts'),
      [
        'class ForeignRefusal extends Error {',
        "  name = 'DevStandRunnerRefusal';",
        "  code = 'dev-stand-declaration-invalid';",
        '}',
        "throw new ForeignRefusal('dev-stand-declaration-invalid: foreign defineDevStand refusal');",
        '',
      ].join('\n'),
    );
    const refusal = await expectRefusalCode(
      () =>
        loadDevStandDeclaration({
          cwd: refusalRepo,
          hostSurface: true,
          policyDir,
        }),
      'dev-stand-declaration-invalid',
    );
    expect(refusal.message).toBe(
      'dev-stand-declaration-invalid: foreign defineDevStand refusal',
    );

    const newerRepo = path.join(root, 'newer-repo');
    await mkdir(path.join(newerRepo, 'node_modules/stitchdevkit'), { recursive: true });
    await writeFile(
      path.join(newerRepo, 'node_modules/stitchdevkit/package.json'),
      JSON.stringify({ name: 'stitchdevkit', version: '9.9.9' }),
    );
    await writeFile(
      path.join(newerRepo, 'devkit.dev.ts'),
      "export default { id: 'newer-demo', unknownFutureField: true, roles: [] };\n",
    );
    const newerErr = await expectRefusalCode(
      () =>
        loadDevStandDeclaration({
          cwd: newerRepo,
          hostSurface: true,
          policyDir,
          version: '0.309.1',
        }),
      'dev-stand-declaration-invalid',
    );
    expect(newerErr.message).toContain('devkit update');
    expect(newerErr.message).toContain('9.9.9');

    const missingPkgRepo = path.join(root, 'missing-pkg-repo');
    await mkdir(missingPkgRepo, { recursive: true });
    await writeFile(
      path.join(missingPkgRepo, 'devkit.dev.ts'),
      "import { nope } from 'definitely-absent-package-xyz';\nexport default nope;\n",
    );
    const missingErr = await expectRefusalCode(
      () =>
        loadDevStandDeclaration({
          cwd: missingPkgRepo,
          hostSurface: true,
          policyDir,
        }),
      'dev-stand-declaration-invalid',
    );
    expect(missingErr.message).toContain('definitely-absent-package-xyz');
  });

  test('a --bun-path that does not name bun is refused by name, and one that does is the bun the declaration loads with', async () => {
    const root = await tempRoot('dev-stand-subproc-bun-');
    const policyDir = path.join(root, 'empty-policy');
    const refused = await expectRefusalCode(
      () =>
        resolveBunForDeclarationLoader({
          bunPath: SHARED_NON_SHELL_EXECUTABLE,
          policyDir,
        }),
      'dev-stand-executable-unsafe',
    );
    expect(refused.message).toContain(
      `--bun-path ${SHARED_NON_SHELL_EXECUTABLE} does not name a bun`,
    );
    expect(
      await resolveBunForDeclarationLoader({ bunPath: process.execPath, policyDir }),
    ).toBe(process.execPath);
  });

  test('compiled standalone devkit dev and devkit dev load devkit.dev.ts with node_modules imports and host defaults', async () => {
    const root = await tempRoot('dev-stand-compiled-nm-');
    const binDir = path.join(root, 'bin');
    const nodeRoot = path.join(root, 'node-root');
    const policyDir = path.join(nodeRoot, 'etc/stitchdevkit');
    await mkdir(binDir, { recursive: true });
    await mkdir(policyDir, { recursive: true });

    const repoDir = await createRepoWithNodeModulesImports(root, {
      installedDevkitVersion: '0.308.0',
    });

    await writeNodeSettings(policyDir, {
      'stand-defaults': { user: 'root', bunPath: process.execPath },
    });

    const binaryPath = path.join(binDir, 'stitchdevkit-node');
    await cachedBuildBinary({ sourceRoot: RELEASE_SRC_ROOT })(
      MULTICALL_ENTRY,
      binaryPath,
    );
    await chmod(binaryPath, 0o755);

    const devkitLink = path.join(binDir, 'devkit');
    await symlink(binaryPath, devkitLink);

    const env = { [NODE_ROOT_ENVIRONMENT]: nodeRoot };
    const viaDevkit = await runProcess(
      [devkitLink, 'dev', 'explain', '--json'],
      repoDir,
      {
        environmentWith: env,
        timeoutMs: 30_000,
      },
    );
    expect(viaDevkit.stderr).toBe('');
    expect(viaDevkit.exitCode).toBe(0);
    const viaJson = JSON.parse(viaDevkit.stdout);
    expect(viaJson.plan.id).toBe('compiled-workspace-demo');
    const [unit] = viaJson.plan.units;
    expect(unit?.environmentFile.contents).toContain('PORT="4310"\n');
    expect(unit?.contents).toContain(`EnvironmentFile=${unit?.environmentFile.path}`);
  }, 150_000);
});
