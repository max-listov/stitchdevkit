import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { BatchLandReportSchema } from '../src/batch-land/contract.ts';
import { landPreparedBatch } from '../src/batch-land/land.ts';
import { prepareBatchLandManifest } from '../src/batch-land/prepare.ts';
import {
  DESKTOP_DEV_STACK_FILE,
  DEV_STAND_DECLARATION_FILE,
} from '../src/batch-land/stand-contract.ts';
import { BATCH_LAND_CLI, writeBatchTree } from './fixtures/batch-land-helpers.ts';

const temp = temporaryRoots();
const DESKTOP_DEV_INDEX = Bun.resolveSync(
  '../release/src/desktop-dev/index.ts',
  import.meta.dir,
);

function buildDesktopStackSource(options: {
  readonly repoRootExpr: string;
  readonly productName: string;
  readonly lockfiles: readonly string[];
  readonly cargoLockFiles?: readonly string[];
  readonly withRuntime?: boolean;
  readonly managerKind?: 'launchd';
  readonly exportStyle?: 'named-factory' | 'default-factory' | 'default-object';
  readonly noisy?: boolean;
}): string {
  const managerLiteral = `{ kind: 'launchd', label: 'com.example.desktop.dev', plistPath: path.join(repoRoot, 'desktop.plist') }`;
  const lockfileExprs = options.lockfiles.map((rel) =>
    path.isAbsolute(rel)
      ? JSON.stringify(rel)
      : `path.join(repoRoot, ${JSON.stringify(rel)})`,
  );
  const cargoExprs = (options.cargoLockFiles ?? []).map((rel) =>
    path.isAbsolute(rel)
      ? JSON.stringify(rel)
      : `path.join(repoRoot, ${JSON.stringify(rel)})`,
  );
  const stackExpr = [
    'defineDesktopDevStack({',
    '  repositoryRoot: repoRoot,',
    "  logDirectory: path.join(repoRoot, 'logs'),",
    "  appDataDirectory: path.join(repoRoot, 'data'),",
    "  viteCommand: ['bun', 'run', 'vite'],",
    "  appCommand: ['bun', 'run', 'dev'],",
    "  bundleId: 'com.example.desktop.dev',",
    "  binaryName: 'desktop-app',",
    `  productName: ${JSON.stringify(options.productName)},`,
    '  ownerCommandMatcher: /owner\\.ts$/u,',
    `  lockfiles: [${lockfileExprs.join(', ')}],`,
    ...(cargoExprs.length > 0 ? [`  cargoLockFiles: [${cargoExprs.join(', ')}],`] : []),
    "  restartGate: { sealDirectory: path.join(repoRoot, 'data/seals') },",
    `  manager: ${managerLiteral},`,
    ...(options.withRuntime ? ['  runtimeProcessMatcher: () => true,'] : []),
    '})',
  ].join('\n');

  const lines = [
    "import path from 'node:path';",
    `import { defineDesktopDevStack } from ${JSON.stringify(DESKTOP_DEV_INDEX)};`,
    `const repoRoot = ${options.repoRootExpr};`,
  ];
  if (options.noisy) {
    lines.push("console.log('noisy-stand-module-stdout-banner');");
    lines.push('setInterval(() => {}, 60_000);');
  }
  const style = options.exportStyle ?? 'named-factory';
  if (style === 'default-object') {
    lines.push(`export default ${stackExpr};`);
  } else if (style === 'default-factory') {
    lines.push(`export default function () { return ${stackExpr}; }`);
  } else {
    lines.push(`export function createDesktopDevStack() { return ${stackExpr}; }`);
  }
  return `${lines.join('\n')}\n`;
}

describe('batch-land stand restart discovery and warnings', () => {
  test('devkit land apply --check and apply read declared desktop-dev lockfiles, cargoLockFiles and restartPaths without --warn-prefix and deduplicate manual prefixes', async () => {
    const work = await temp('batch-land-stand-');
    const checkoutRoot = path.join(work, 'checkout');
    const stagedRoot = path.join(work, 'staged');
    const lockDir = path.join(work, 'locks');
    const manifestPath = path.join(work, 'manifest.json');
    const externalCargoLock = path.join(work, 'external-cargo-cache.lock');

    await writeBatchTree(checkoutRoot, {
      'bun.lock': 'lock-v1\n',
      'shells/desktop/bun.lock': 'desktop-lock-v1\n',
      'shells/desktop/old.lock': 'old-lock-v1\n',
      'shells/desktop/src-tauri/Cargo.lock': 'cargo-v1\n',
      'shells/desktop/src-tauri/src/main.rs': 'fn main() {}\n',
      'shells/desktop/src-tauri-tools/helper.rs': 'pub fn help() {}\n',
      'packages/desktop-runtime/src/index.ts': 'export const rt = 1;\n',
      'packages/web/src/App.tsx': 'export const app = 1;\n',
      'infra/deploy.yaml': 'replicas: 1\n',
      'shells/desktop/scripts/dev/stack.ts': buildDesktopStackSource({
        repoRootExpr: "path.resolve(import.meta.dir, '../../../..')",
        productName: 'Desktop Dev',
        lockfiles: ['bun.lock', 'shells/desktop/bun.lock', 'shells/desktop/old.lock'],
        cargoLockFiles: [externalCargoLock, 'shells/desktop/src-tauri/Cargo.lock'],
        withRuntime: true,
        exportStyle: 'named-factory',
        noisy: true,
      }),
      [DEV_STAND_DECLARATION_FILE]: `${JSON.stringify(
        {
          schema: 'devkit-dev-stand/v1',
          stands: [
            {
              kind: 'desktop-dev',
              module: 'shells/desktop/scripts/dev/stack.ts',
              export: 'createDesktopDevStack',
              restartPaths: [
                {
                  path: 'shells/desktop/src-tauri',
                  restarts: 'native app rebuild and relaunch',
                },
                {
                  path: 'packages/desktop-runtime',
                  restarts: 'desktop runtime',
                },
              ],
            },
          ],
        },
        null,
        2,
      )}\n`,
    });

    await writeBatchTree(stagedRoot, {
      'bun.lock': 'lock-v2\n',
      'shells/desktop/bun.lock': 'desktop-lock-v2\n',
      'shells/desktop/src-tauri/Cargo.lock': 'cargo-v2\n',
      'shells/desktop/src-tauri/src/main.rs': 'fn main() { println!("v2"); }\n',
      'shells/desktop/src-tauri-tools/helper.rs': 'pub fn help() { let _ = 2; }\n',
      'packages/desktop-runtime/src/index.ts': 'export const rt = 2;\n',
      'packages/web/src/App.tsx': 'export const app = 2;\n',
      'infra/deploy.yaml': 'replicas: 2\n',
    });

    const prepared = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'prepare',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--remove',
        'shells/desktop/old.lock',
        '--out',
        manifestPath,
      ],
      work,
    );
    expect(prepared.exitCode).toBe(0);

    /* 1. apply --check --json WITHOUT any --warn-prefix emits stand-restart warnings and keeps stdout pure JSON. */
    const checkJson = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'apply',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--manifest',
        manifestPath,
        '--lock-dir',
        lockDir,
        '--check',
        '--json',
      ],
      work,
    );
    expect(checkJson.exitCode).toBe(0);
    expect(checkJson.stdout).not.toContain('noisy-stand-module-stdout-banner');
    const checkReport = BatchLandReportSchema.parse(JSON.parse(checkJson.stdout));
    expect(checkReport.status).toBe('checked');
    expect(checkReport.warnings).toEqual([
      {
        code: 'stand-restart',
        path: 'bun.lock',
        detail:
          'restarts stand "Desktop Dev" group (owner, Vite, app, runtime) via declared lockfiles',
      },
      {
        code: 'stand-restart',
        path: 'packages/desktop-runtime/src/index.ts',
        detail:
          'restarts stand "Desktop Dev" (desktop runtime) via declared restart path "packages/desktop-runtime"',
      },
      {
        code: 'stand-restart',
        path: 'shells/desktop/bun.lock',
        detail:
          'restarts stand "Desktop Dev" group (owner, Vite, app, runtime) via declared lockfiles',
      },
      {
        code: 'stand-restart',
        path: 'shells/desktop/old.lock',
        detail:
          'restarts stand "Desktop Dev" group (owner, Vite, app, runtime) via declared lockfiles',
      },
      {
        code: 'stand-restart',
        path: 'shells/desktop/src-tauri/Cargo.lock',
        detail:
          'restarts stand "Desktop Dev" native build (app) via declared cargoLockFiles',
      },
      {
        code: 'stand-restart',
        path: 'shells/desktop/src-tauri/src/main.rs',
        detail:
          'restarts stand "Desktop Dev" (native app rebuild and relaunch) via declared restart path "shells/desktop/src-tauri"',
      },
    ]);

    /* 2. Human output names the restarted stand group and parts clearly. */
    const checkHuman = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'apply',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--manifest',
        manifestPath,
        '--lock-dir',
        lockDir,
        '--check',
      ],
      work,
    );
    expect(checkHuman.exitCode).toBe(0);
    expect(checkHuman.stdout).toContain(
      'warning [stand-restart] bun.lock: restarts stand "Desktop Dev" group (owner, Vite, app, runtime) via declared lockfiles',
    );
    expect(checkHuman.stdout).not.toContain('src-tauri-tools/helper.rs');
    expect(checkHuman.stdout).not.toContain('packages/web/src/App.tsx');

    /* 3. --warn-prefix still warns on paths outside stand coverage and does NOT duplicate stand-covered paths. */
    const withManualPrefixes = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'apply',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--manifest',
        manifestPath,
        '--lock-dir',
        lockDir,
        '--warn-prefix',
        'bun.lock',
        '--warn-prefix',
        'shells/desktop',
        '--warn-prefix',
        'infra',
        '--check',
        '--json',
      ],
      work,
    );
    expect(withManualPrefixes.exitCode).toBe(0);
    const dedupReport = BatchLandReportSchema.parse(
      JSON.parse(withManualPrefixes.stdout),
    );
    expect(
      dedupReport.warnings.filter((warning) => warning.path === 'bun.lock'),
    ).toHaveLength(1);
    expect(
      dedupReport.warnings.filter(
        (warning) => warning.path === 'shells/desktop/bun.lock',
      ),
    ).toHaveLength(1);
    expect(
      dedupReport.warnings.filter((warning) => warning.code === 'sensitive-path-prefix'),
    ).toEqual([
      {
        code: 'sensitive-path-prefix',
        path: 'infra/deploy.yaml',
        detail: 'path "infra/deploy.yaml" falls under sensitive prefix "infra"',
      },
      {
        code: 'sensitive-path-prefix',
        path: 'shells/desktop/src-tauri-tools/helper.rs',
        detail:
          'path "shells/desktop/src-tauri-tools/helper.rs" falls under sensitive prefix "shells/desktop"',
      },
    ]);

    /* 4. Real devkit land apply (not --check) commits files and emits stand-restart warnings. */
    const applied = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'apply',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--manifest',
        manifestPath,
        '--lock-dir',
        lockDir,
        '--json',
      ],
      work,
    );
    expect(applied.exitCode).toBe(0);
    const appliedReport = BatchLandReportSchema.parse(JSON.parse(applied.stdout));
    expect(appliedReport.status).toBe('ok');
    expect(appliedReport.warnings).toEqual(checkReport.warnings);
    expect(await readFile(path.join(checkoutRoot, 'bun.lock'), 'utf8')).toBe('lock-v2\n');
  });

  test('auto-discovers devkit.desktop-dev.ts, supports multiple stands and launchd, and stays silent on unrelated paths or stand-free checkouts', async () => {
    const work = await temp('batch-land-stand-auto-');
    const autoCheckout = path.join(work, 'auto-checkout');
    const autoStaged = path.join(work, 'auto-staged');
    const unrelatedStaged = path.join(work, 'unrelated-staged');
    const plainCheckout = path.join(work, 'plain-checkout');
    const plainStaged = path.join(work, 'plain-staged');
    const multiCheckout = path.join(work, 'multi-checkout');
    const multiStaged = path.join(work, 'multi-staged');
    const lockDir = path.join(work, 'locks');

    /* Auto-discovered devkit.desktop-dev.ts with default factory, launchd manager, no runtime hooks. */
    await writeBatchTree(autoCheckout, {
      'bun.lock': 'v1\n',
      'src/page.ts': 'export const page = 1;\n',
      [DESKTOP_DEV_STACK_FILE]: buildDesktopStackSource({
        repoRootExpr: 'import.meta.dir',
        productName: 'Studio Dev',
        lockfiles: ['bun.lock'],
        withRuntime: false,
        managerKind: 'launchd',
        exportStyle: 'default-factory',
      }),
    });
    await writeBatchTree(autoStaged, { 'bun.lock': 'v2\n' });
    const autoPrep = await prepareBatchLandManifest({
      checkoutRoot: autoCheckout,
      stagedRoot: autoStaged,
    });
    const autoReport = await landPreparedBatch({
      checkoutRoot: autoCheckout,
      stagedRoot: autoStaged,
      manifest: autoPrep.manifest,
      check: true,
      lock: { lockDir },
    });
    expect(autoReport.status).toBe('checked');
    expect(autoReport.warnings).toEqual([
      {
        code: 'stand-restart',
        path: 'bun.lock',
        detail:
          'restarts stand "Studio Dev" group (owner, Vite, app) via declared lockfiles',
      },
    ]);

    /* Negative control 1: manifest touching only non-stand paths emits zero warnings. */
    await writeBatchTree(unrelatedStaged, { 'src/page.ts': 'export const page = 2;\n' });
    const unrelatedPrep = await prepareBatchLandManifest({
      checkoutRoot: autoCheckout,
      stagedRoot: unrelatedStaged,
    });
    const unrelatedReport = await landPreparedBatch({
      checkoutRoot: autoCheckout,
      stagedRoot: unrelatedStaged,
      manifest: unrelatedPrep.manifest,
      check: true,
      lock: { lockDir },
    });
    expect(unrelatedReport.status).toBe('checked');
    expect(unrelatedReport.warnings).toEqual([]);

    /* Negative control 2: consumer without any stand declaration behaves identically to before. */
    await writeBatchTree(plainCheckout, { 'bun.lock': 'v1\n' });
    await writeBatchTree(plainStaged, { 'bun.lock': 'v2\n' });
    const plainPrep = await prepareBatchLandManifest({
      checkoutRoot: plainCheckout,
      stagedRoot: plainStaged,
    });
    const plainReport = await landPreparedBatch({
      checkoutRoot: plainCheckout,
      stagedRoot: plainStaged,
      manifest: plainPrep.manifest,
      check: true,
      lock: { lockDir },
    });
    expect(plainReport.status).toBe('checked');
    expect(plainReport.warnings).toEqual([]);

    const plainManual = await landPreparedBatch({
      checkoutRoot: plainCheckout,
      stagedRoot: plainStaged,
      manifest: plainPrep.manifest,
      check: true,
      warnPathPrefixes: ['bun.lock'],
      lock: { lockDir },
    });
    expect(plainManual.warnings).toEqual([
      {
        code: 'sensitive-path-prefix',
        path: 'bun.lock',
        detail: 'path "bun.lock" falls under sensitive prefix "bun.lock"',
      },
    ]);

    /* Multiple stands in one checkout sharing bun.lock warn for each affected stand with custom name override. */
    await writeBatchTree(multiCheckout, {
      'bun.lock': 'v1\n',
      'scripts/dev/stacks.ts': [
        "import path from 'node:path';",
        `import { defineDesktopDevStack } from ${JSON.stringify(DESKTOP_DEV_INDEX)};`,
        "const repoRoot = path.resolve(import.meta.dir, '../..');",
        'const base = (productName: string, name: string) => defineDesktopDevStack({',
        '  repositoryRoot: repoRoot,',
        "  logDirectory: path.join(repoRoot, 'logs'),",
        "  appDataDirectory: path.join(repoRoot, 'data'),",
        "  viteCommand: ['bun', 'vite'],",
        "  appCommand: ['bun', 'dev'],",
        "  bundleId: 'com.example.multi.dev',",
        "  binaryName: 'multi-app',",
        '  productName,',
        '  ownerCommandMatcher: /owner/,',
        "  lockfiles: [path.join(repoRoot, 'bun.lock')],",
        "  restartGate: { sealDirectory: path.join(repoRoot, 'seals') },",
        "  manager: { kind: 'launchd', label: 'com.example.' + name, plistPath: path.join(repoRoot, name + '.plist') },",
        '});',
        "export const primaryStack = base('Primary Dev', 'primary-dev');",
        "export const companionStack = () => base('Companion Dev', 'companion-dev');",
        '',
      ].join('\n'),
      [DEV_STAND_DECLARATION_FILE]: JSON.stringify({
        schema: 'devkit-dev-stand/v1',
        stands: [
          {
            kind: 'desktop-dev',
            module: 'scripts/dev/stacks.ts',
            export: 'primaryStack',
            name: 'Primary Desktop Stand',
          },
          {
            kind: 'desktop-dev',
            module: 'scripts/dev/stacks.ts',
            export: 'companionStack',
          },
        ],
      }),
    });
    await writeBatchTree(multiStaged, { 'bun.lock': 'v2\n' });
    const multiPrep = await prepareBatchLandManifest({
      checkoutRoot: multiCheckout,
      stagedRoot: multiStaged,
    });
    const multiReport = await landPreparedBatch({
      checkoutRoot: multiCheckout,
      stagedRoot: multiStaged,
      manifest: multiPrep.manifest,
      check: true,
      lock: { lockDir },
    });
    expect(multiReport.status).toBe('checked');
    expect(multiReport.warnings).toEqual([
      {
        code: 'stand-restart',
        path: 'bun.lock',
        detail:
          'restarts stand "Primary Desktop Stand" group (owner, Vite, app) via declared lockfiles',
      },
      {
        code: 'stand-restart',
        path: 'bun.lock',
        detail:
          'restarts stand "Companion Dev" group (owner, Vite, app) via declared lockfiles',
      },
    ]);
  });
});
