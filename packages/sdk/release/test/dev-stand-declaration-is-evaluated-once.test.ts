import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineDevStand, resolveDevStandRoleUnit } from '../src/dev-stand/contract.ts';
import { loadDevStandDeclaration } from '../src/dev-stand/discover.ts';
import { parseDevStandOwnership } from '../src/dev-stand/ownership-section.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';
import { loadDevStandModuleViaBunSubprocess } from '../src/dev-stand/subprocess-loader.ts';

/*
 * A `devkit.dev.ts` imports `stitchdevkit/release/dev-stand`, an entry that reaches the dev stand's
 * contract and renderer and nothing else of the release, so `devkit dev` evaluates it in its own
 * `bun` once, quickly, with no stand-in for any module. The release barrel no longer holds those
 * names: a declaration that still asks it for one is refused with the import to write.
 */

const temp = temporaryRoots();

const PACKAGE_ROOT = path.resolve(import.meta.dir, '../..');
const ENTRY = path.join(PACKAGE_ROOT, 'release/src/dev-stand/index.ts');
const BARREL = path.join(PACKAGE_ROOT, 'release/src/index.ts');

/** Every module a source reaches by relative imports, itself included. */
async function relativeClosure(entry: string): Promise<Set<string>> {
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  const reached = new Set<string>();
  const pending = [entry];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (reached.has(file)) continue;
    reached.add(file);
    for (const { path: specifier } of transpiler.scanImports(
      await readFile(file, 'utf8'),
    ))
      if (specifier.startsWith('.'))
        pending.push(path.resolve(path.dirname(file), specifier));
  }
  return reached;
}

/** A project whose `stitchdevkit` is this package's source, and its declaration. */
async function project(declaration: string): Promise<string> {
  const root = await temp('devkit-dev-declaration-');
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await symlink(PACKAGE_ROOT, path.join(root, 'node_modules/stitchdevkit'));
  await writeFile(path.join(root, 'devkit.dev.ts'), declaration);
  return root;
}

const load = (root: string) =>
  loadDevStandModuleViaBunSubprocess({
    projectRoot: root,
    configFile: path.join(root, 'devkit.dev.ts'),
    bunExecutable: process.execPath,
  });

/** A line of a declaration that counts its evaluations in a file beside it. */
const COUNT_EVALUATION = [
  "import { appendFileSync } from 'node:fs';",
  "appendFileSync(new URL('./evaluations', import.meta.url).pathname, 'x');",
].join('\n');

const STAND =
  "{ id: 'shop', slice: 'dev-stands.slice', roles: [{ id: 'api', cwd: '.', command: { executable: 'bun', args: ['app.ts'] }, memoryPause: { mode: 'keep', reason: 'the only role' } }] }";

describe('a dev stand declaration', () => {
  test('the barrel exposes the dev-stand contract, renderer and ownership parser directly', () => {
    const stand = defineDevStand({
      id: 'shop',
      slice: 'dev-stands.slice',
      roles: [
        {
          id: 'api',
          cwd: '.',
          command: { executable: 'bun', args: ['app.ts'] },
          memoryPause: { mode: 'keep', reason: 'the only role' },
        },
      ],
    });
    const [role] = stand.roles;
    if (role === undefined) throw new Error('expected declared role');
    expect(resolveDevStandRoleUnit(stand.id, role)).toBe('shop-api-dev.service');
    expect(typeof renderDevStandPlan).toBe('function');
    expect(typeof parseDevStandOwnership).toBe('function');
  });

  test('its entry reaches the stand contract, its renderer and their pure helpers, never the release barrel', async () => {
    const reached = await relativeClosure(ENTRY);
    expect(reached.has(BARREL)).toBe(false);
    expect([...reached].map((file) => path.relative(PACKAGE_ROOT, file)).sort()).toEqual([
      'release/src/contract/boot-probe.ts',
      'release/src/contract/http-headers.ts',
      'release/src/contract/macos-application.ts',
      'release/src/contract/node-directories.ts',
      'release/src/contract/node-sockets.ts',
      'release/src/contract/paths.ts',
      'release/src/contract/primitives.ts',
      'release/src/contract/reserved-names.ts',
      'release/src/contract/systemd-isolation.ts',
      'release/src/contract/systemd-policy.ts',
      'release/src/contract/systemd-schedule.ts',
      'release/src/dev-stand/contract.ts',
      'release/src/dev-stand/index.ts',
      'release/src/dev-stand/lifecycle-contract.ts',
      'release/src/dev-stand/ownership-section.ts',
      'release/src/dev-stand/platform-profiles.ts',
      'release/src/dev-stand/platform-schemas.ts',
      'release/src/dev-stand/reload-contract.ts',
      'release/src/dev-stand/render.ts',
      'release/src/dev-stand/role-dependencies.ts',
      'release/src/dev-stand/scheduled-role.ts',
      'release/src/dev-stand/shell-executable.ts',
      'release/src/node/dev-stands/errors.ts',
      'release/src/node/dev-stands/recoverable-path-validation.ts',
      'release/src/process/process-stop-order.ts',
      'release/src/supervisor/named-launcher.ts',
      'release/src/supervisor/service-environment-file.ts',
      'release/src/supervisor/systemd-schedule-directives.ts',
      'release/src/supervisor/systemd-unit-lifecycle.ts',
      'release/src/supervisor/systemd-unit-values.ts',
      'src/absolute-path.ts',
      'src/canonical-json-policy.ts',
      'src/canonical-json.ts',
      'src/canonical-serialization.ts',
      'src/coded-error.ts',
      'src/devkit-folders.ts',
      'src/posix-path.ts',
      'src/process-names.ts',
    ]);
  });

  test('is evaluated once and gives what it exported', async () => {
    const root = await project(
      `${COUNT_EVALUATION}\nimport { defineDevStand } from 'stitchdevkit/release/dev-stand';\nexport default defineDevStand(${STAND});\n`,
    );
    const loaded = await load(root);
    expect(loaded.found).toBe(true);
    expect(loaded.candidate).toMatchObject({ id: 'shop', roles: [{ id: 'api' }] });
    expect(await readFile(path.join(root, 'evaluations'), 'utf8')).toBe('x');
  });

  test('that fails on its own is evaluated once, and its failure is the answer', async () => {
    const root = await project(
      `${COUNT_EVALUATION}\nimport { defineDevStand } from 'stitchdevkit/release/dev-stand';\nvoid defineDevStand;\nthrow new Error('STAND_TOKEN is not set');\n`,
    );
    await expect(load(root)).rejects.toThrow('STAND_TOKEN is not set');
    expect(await readFile(path.join(root, 'evaluations'), 'utf8')).toBe('x');
  });

  test('that asks the release barrel for a stand name is refused with the import to write', async () => {
    const root = await project(
      `${COUNT_EVALUATION}\nimport { defineDevStand } from 'stitchdevkit/release';\nexport default defineDevStand(${STAND});\n`,
    );
    await expect(load(root)).rejects.toThrow(
      `${path.join(root, 'devkit.dev.ts')} imports defineDevStand from 'stitchdevkit/release', which no longer exports the dev stand declaration; import it from 'stitchdevkit/release/dev-stand': import { defineDevStand } from 'stitchdevkit/release/dev-stand';`,
    );
    expect(await Bun.file(path.join(root, 'evaluations')).exists()).toBe(false);
  });

  test('that asks the release barrel for several stand names is given one line naming them all', async () => {
    const root = await project(
      `import { defineDevStand, type DevStandDeclaration, renderDevStandPlan as render } from 'stitchdevkit/release';\nconst stand: DevStandDeclaration = defineDevStand(${STAND});\nvoid render;\nexport default stand;\n`,
    );
    await expect(load(root)).rejects.toThrow(
      "imports defineDevStand, DevStandDeclaration, renderDevStandPlan from 'stitchdevkit/release', which no longer exports the dev stand declaration; import them from 'stitchdevkit/release/dev-stand': import { defineDevStand, type DevStandDeclaration, renderDevStandPlan as render } from 'stitchdevkit/release/dev-stand';",
    );
  });

  test('a type-only import of the barrel keeps its names types in the line to write', async () => {
    const root = await project(
      `import type {\n  DevStandDeclaration as Stand,\n} from 'stitchdevkit/release';\nimport { defineDevStand } from 'stitchdevkit/release';\nconst stand: Stand = defineDevStand(${STAND});\nexport default stand;\n`,
    );
    await expect(load(root)).rejects.toThrow(
      "import { defineDevStand, type DevStandDeclaration as Stand } from 'stitchdevkit/release/dev-stand';",
    );
  });

  test('negative control: a name the barrel never held is not mistaken for a moved one', async () => {
    const root = await project(
      "import { notAReleaseName } from 'stitchdevkit/release';\nexport default notAReleaseName;\n",
    );
    const refusal = load(root);
    await expect(refusal).rejects.toThrow("Export named 'notAReleaseName' not found");
    await expect(refusal).rejects.not.toThrow('stitchdevkit/release/dev-stand');
  });

  test('loads defineDevStand in a filtered monorepo without root node_modules/stitchdevkit while keeping schema validation and barrel refusals', async () => {
    const root = await temp('devkit-dev-filtered-monorepo-');
    await mkdir(path.join(root, 'node_modules', '.bun'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify({ name: 'filtered-monorepo', private: true })}\n`,
    );
    await writeFile(path.join(root, 'ports.ts'), 'export const API_PORT = 4321;\n');
    await writeFile(
      path.join(root, 'devkit.dev.ts'),
      [
        "import { defineDevStand, resolveDevStandRoleUnit } from 'stitchdevkit/release/dev-stand';",
        "import { API_PORT } from './ports.ts';",
        "const unit = resolveDevStandRoleUnit('filtered-stand', { id: 'api' });",
        'export default defineDevStand({',
        "  id: 'filtered-stand',",
        "  slice: 'dev-stands.slice',",
        '  roles: [{',
        "    id: 'api',",
        '    unit,',
        '    environment: { PORT: String(API_PORT) },',
        "    command: { executable: 'bun', args: ['app.ts'] },",
        "    memoryPause: { mode: 'keep', reason: 'api' },",
        '  }],',
        '});',
        '',
      ].join('\n'),
    );

    const loaded = await loadDevStandDeclaration({
      cwd: root,
      bunPath: process.execPath,
      hostSurface: true,
    });
    expect(loaded.declaration.id).toBe('filtered-stand');
    expect(loaded.declaration.roles[0]?.unit).toBe('filtered-stand-api-dev.service');
    expect(loaded.declaration.roles[0]?.environment?.PORT).toBe('4321');

    // Zero-runtime type-only form also loads cleanly.
    await writeFile(
      path.join(root, 'devkit.dev.ts'),
      [
        "import type { DevStandDeclarationInput } from 'stitchdevkit/release/dev-stand';",
        'export const devStand = {',
        "  id: 'type-only-stand',",
        '  roles: [{',
        "    id: 'api',",
        "    command: { executable: 'bun', args: ['app.ts'] },",
        "    memoryPause: { mode: 'keep', reason: 'api' },",
        '  }],',
        '} satisfies DevStandDeclarationInput;',
        '',
      ].join('\n'),
    );
    const typeOnly = await loadDevStandDeclaration({
      cwd: root,
      bunPath: process.execPath,
      hostSurface: true,
    });
    expect(typeOnly.declaration.id).toBe('type-only-stand');

    // Negative control 1: invalid schema input is still refused by DevStandDeclarationSchema.
    await writeFile(
      path.join(root, 'devkit.dev.ts'),
      [
        "import { defineDevStand } from 'stitchdevkit/release/dev-stand';",
        "export default defineDevStand({ id: 'invalid-stand', roles: [] });",
        '',
      ].join('\n'),
    );
    await expect(
      loadDevStandDeclaration({
        cwd: root,
        bunPath: process.execPath,
        hostSurface: true,
      }),
    ).rejects.toThrow('dev-stand-declaration-invalid');

    // Negative control 2: importing defineDevStand from removed barrel is still refused with migration hint.
    await writeFile(
      path.join(root, 'devkit.dev.ts'),
      [
        "import { defineDevStand } from 'stitchdevkit/release';",
        `export default defineDevStand(${STAND});`,
        '',
      ].join('\n'),
    );
    await expect(
      loadDevStandDeclaration({
        cwd: root,
        bunPath: process.execPath,
        hostSurface: true,
      }),
    ).rejects.toThrow("import { defineDevStand } from 'stitchdevkit/release/dev-stand';");
  });
});
