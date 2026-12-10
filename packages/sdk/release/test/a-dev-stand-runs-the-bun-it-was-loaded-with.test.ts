import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import {
  rankedBunCandidates,
  resolveDevStandExecutablePath,
} from '../src/dev-stand/executable.ts';
import {
  loadDevStandModuleViaBunSubprocess,
  resolveBunForDeclarationLoader,
} from '../src/dev-stand/subprocess-loader.ts';
import {
  expectRefusalCode,
  SHARED_NON_SHELL_EXECUTABLE,
} from './fixtures/dev-stand-launcher-host.ts';

const tempRoot = temporaryRoots();

/** Two bins on PATH, each holding a file named bun, and an empty policy directory. */
async function twoBuns(): Promise<{ first: string; second: string; policyDir: string }> {
  const root = await tempRoot.shortRoot('dev-stand-one-bun-');
  await chmod(root, 0o755);
  const paths: string[] = [];
  for (const name of ['first', 'second']) {
    const dir = path.join(root, name);
    await mkdirExactMode(dir, { mode: 0o755, recursive: false });
    const bun = path.join(dir, 'bun');
    await symlink(SHARED_NON_SHELL_EXECUTABLE, bun);
    paths.push(bun);
  }
  const [first, second] = paths;
  if (first === undefined || second === undefined)
    throw new Error('two buns were not made');
  return { first, second, policyDir: path.join(root, 'policy') };
}

describe('the bun of a dev stand', () => {
  test('the loader of devkit.dev.ts and a role whose executable is bun choose the same file from the same lookup', async () => {
    const { first, second, policyDir } = await twoBuns();
    for (const found of [
      [first, second],
      [second, first],
    ]) {
      const lookup = { which: () => found[0] ?? null, whichAll: () => found };
      const loader = await resolveBunForDeclarationLoader({ policyDir, ...lookup });
      const role = resolveDevStandExecutablePath({
        declared: 'bun',
        canonicalRepoRoot: policyDir,
        ...lookup,
      });
      expect(loader).toBe(found[0] ?? '');
      expect(role).toBe(loader);
    }
  });

  test('a named bun that is not one is refused by name, for the loader and for the unit alike', async () => {
    const { first, policyDir } = await twoBuns();
    const lookup = { which: () => first, whichAll: () => [first] };
    for (const refusal of [
      () =>
        resolveBunForDeclarationLoader({
          bunPath: SHARED_NON_SHELL_EXECUTABLE,
          policyDir,
          ...lookup,
        }),
      () =>
        resolveDevStandExecutablePath({
          declared: 'bun',
          canonicalRepoRoot: policyDir,
          bunPath: SHARED_NON_SHELL_EXECUTABLE,
          ...lookup,
        }),
    ]) {
      const refused = await expectRefusalCode(refusal, 'dev-stand-executable-unsafe');
      expect(refused.message).toContain(
        `--bun-path ${SHARED_NON_SHELL_EXECUTABLE} does not name a bun executable`,
      );
    }
    expect(rankedBunCandidates({ bunPath: first, ...lookup })).toEqual([first]);
  });

  test('the host defaults name the bun for the loader as they do for the unit', async () => {
    const { first, second, policyDir } = await twoBuns();
    await mkdir(policyDir, { recursive: true });
    await writeFile(
      path.join(policyDir, 'dev-stand-defaults.json'),
      `${JSON.stringify({ schema: 'dev-stand-host-defaults/v1', bunPath: second })}\n`,
    );
    expect(
      await resolveBunForDeclarationLoader({
        policyDir,
        which: () => first,
        whichAll: () => [first],
      }),
    ).toBe(second);
  });

  test('the loader ends when the declaration is written, though the declaration left a timer running', async () => {
    const root = await tempRoot('dev-stand-live-handle-');
    const configFile = path.join(root, 'devkit.dev.ts');
    await writeFile(
      configFile,
      "setInterval(() => {}, 1 << 30);\nexport default { id: 'live-handle', roles: [] };\n",
    );
    const started = performance.now();
    const loaded = await loadDevStandModuleViaBunSubprocess({
      projectRoot: root,
      configFile,
      bunExecutable: process.execPath,
      timeoutMs: 20_000,
    });
    expect(loaded).toEqual({ found: true, candidate: { id: 'live-handle', roles: [] } });
    /* The budget the exit protects: well inside the load deadline, which a held loader reaches. */
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 60_000);
});
