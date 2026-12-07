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
  test('subprocessLoader resolves repository node_modules packages, extensionless TS imports, and ignores config stdout', async () => {
    const root = await tempRoot('dev-stand-subproc-ok-');
    const repoDir = await createRepoWithNodeModulesImports(root);

    const loaded = await loadDevStandDeclaration({
      cwd: repoDir,
      hostSurface: true,
      subprocessLoader: true,
      policyDir: path.join(root, 'empty-policy'),
    });

    expect(loaded.declaration.id).toBe('compiled-workspace-demo');
    expect(loaded.declaration.roles).toHaveLength(1);
    expect(loaded.declaration.roles[0]?.environment?.PORT).toBe('4310');
  });

  test('subprocessLoader preserves cross-realm DevStandRunnerRefusal codes, version hints, and load failures', async () => {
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
          subprocessLoader: true,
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
          subprocessLoader: true,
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
          subprocessLoader: true,
          policyDir,
        }),
      'dev-stand-declaration-invalid',
    );
    expect(missingErr.message).toContain('definitely-absent-package-xyz');
  });

  test('resolveBunForDeclarationLoader ignores non-bun --bun-path overrides and still finds a real bun runtime', async () => {
    const root = await tempRoot('dev-stand-subproc-bun-');
    const resolved = await resolveBunForDeclarationLoader({
      bunPath: SHARED_NON_SHELL_EXECUTABLE,
      policyDir: path.join(root, 'empty-policy'),
    });
    expect(path.basename(resolved)).toMatch(/^bun/i);
  });

  test('compiled standalone devkit-dev and devkit dev load devkit.dev.ts with node_modules imports and host defaults', async () => {
    const root = await tempRoot('dev-stand-compiled-nm-');
    const binDir = path.join(root, 'bin');
    const nodeRoot = path.join(root, 'node-root');
    const policyDir = path.join(nodeRoot, 'etc/stitchdevkit');
    await mkdir(binDir, { recursive: true });
    await mkdir(policyDir, { recursive: true });

    const repoDir = await createRepoWithNodeModulesImports(root, {
      installedDevkitVersion: '0.308.0',
    });

    await writeFile(
      path.join(policyDir, 'dev-stand-defaults.json'),
      `${JSON.stringify({
        schema: 'dev-stand-host-defaults/v1',
        user: 'root',
        bunPath: SHARED_NON_SHELL_EXECUTABLE,
      })}\n`,
    );

    const binaryPath = path.join(binDir, 'stitchdevkit-node');
    await cachedBuildBinary({ sourceRoot: RELEASE_SRC_ROOT })(
      MULTICALL_ENTRY,
      binaryPath,
    );
    await chmod(binaryPath, 0o755);

    const devkitDevLink = path.join(binDir, 'devkit-dev');
    const devkitLink = path.join(binDir, 'devkit');
    await symlink(binaryPath, devkitDevLink);
    await symlink(binaryPath, devkitLink);

    const env = { [NODE_ROOT_ENVIRONMENT]: nodeRoot };
    const direct = await runProcess([devkitDevLink, 'explain', '--json'], repoDir, {
      environmentWith: env,
      timeoutMs: 30_000,
    });
    expect(direct.stderr).toBe('');
    expect(direct.exitCode).toBe(0);
    const directJson = JSON.parse(direct.stdout);
    expect(directJson.plan.id).toBe('compiled-workspace-demo');
    expect(directJson.plan.units[0]?.contents).toContain('Environment="PORT=4310"');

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
    expect(JSON.parse(viaDevkit.stdout).plan.id).toBe('compiled-workspace-demo');
  }, 150_000);
});
