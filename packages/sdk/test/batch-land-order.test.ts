import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { orderBatchWritePaths } from '../src/batch-land/index.ts';
import { writeBatchTree } from './fixtures/batch-land-helpers.ts';

const temp = temporaryRoots();

describe('orderBatchWritePaths', () => {
  test('an asset import names the asset: a module beside it with its name and a code extension is not its dependency', async () => {
    const checkoutRoot = await temp('batch-order-asset-name-');
    await writeBatchTree(checkoutRoot, {
      'src/b.ts': "import url from './x.png';\nexport const b = url;\n",
      'src/x.png': 'not a module',
      'src/x.png.ts': "import { c } from './c';\nexport const x = c;\n",
    });
    const staged: Record<string, string> = {
      'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
      'src/c.ts': 'export const c = 1;\n',
    };
    const result = await orderBatchWritePaths({
      paths: Object.keys(staged),
      checkoutRoot,
      readSource: async (rel) => staged[rel] ?? null,
    });
    expect(result.writeOrder).toEqual(['src/a.ts', 'src/c.ts']);
  });

  test('a batch whose graph reaches an image import is ordered, and the image is not read as a module directory', async () => {
    const checkoutRoot = await temp('batch-order-asset-');
    await writeBatchTree(checkoutRoot, {
      'src/b.ts':
        "import url from './x.png';\nimport './dir.ts';\nexport const b = url;\n",
      'src/x.png': 'not a module',
      'src/dir.ts/keep': '',
    });
    const result = await orderBatchWritePaths({
      paths: ['src/a.ts'],
      checkoutRoot,
      readSource: async (rel) =>
        rel === 'src/a.ts' ? "import { b } from './b';\nexport const a = b;\n" : null,
    });
    expect(result.writeOrder).toEqual(['src/a.ts']);
  });

  test('orders relative, extension-mapped, JSON, workspace package and transitive barrel imports', async () => {
    const checkoutRoot = await temp('batch-order-monorepo-');
    await writeBatchTree(checkoutRoot, {
      'package.json': JSON.stringify({
        name: 'workspace-root',
        workspaces: ['packages/*'],
      }),
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: {
          '.': { bun: './src/index.ts', default: './src/index.ts' },
          './schema': './src/schema.ts',
          './sub/*': './src/sub/*.ts',
        },
      }),
      'packages/shared/src/index.ts':
        "export { barrelSymbol } from './barrel-leaf.ts';\n",
      'packages/backend/package.json': JSON.stringify({
        name: '@acme/backend',
        main: './src/main.ts',
      }),
      'packages/broken-pkg/package.json': '{ not valid json',
    });

    const stagedSources: Record<string, string> = {
      'packages/shared/src/data.json': '{"version":2}\n',
      'packages/shared/src/schema.ts':
        "import data from './data.json?raw';\nexport const schemaVersion = data;\n",
      'packages/shared/src/barrel-leaf.ts': 'export const barrelSymbol = 42;\n',
      'packages/shared/src/sub/util.ts': 'export const util = true;\n',
      'packages/shared/src/esm.mts': 'export const esm = 1;\n',
      'packages/backend/src/contract.ts': [
        "import { schemaVersion } from '@acme/shared/schema';",
        "import { barrelSymbol } from '@acme/shared';",
        "import { util } from '@acme/shared/sub/util';",
        "import { helper } from './helper.js';",
        "import { esm } from '../../shared/src/esm.mjs';",
        'export const contract = [schemaVersion, barrelSymbol, util, helper, esm];',
      ].join('\n'),
      'packages/backend/src/helper.ts':
        "import { leaf } from './nested';\nexport const helper = leaf;\n",
      'packages/backend/src/nested/index.ts': 'export const leaf = 9;\n',
      'packages/backend/src/styles.css': 'body { color: #111; }\n',
      'packages/backend/src/syntax-error.ts': 'export const broken = (((;\n',
    };

    const result = await orderBatchWritePaths({
      paths: Object.keys(stagedSources),
      checkoutRoot,
      readSource: async (rel) => stagedSources[rel] ?? null,
    });

    const indexOf = (rel: string) => result.writeOrder.indexOf(rel);
    expect(result.writeOrder).toHaveLength(Object.keys(stagedSources).length);
    expect(indexOf('packages/shared/src/data.json')).toBeLessThan(
      indexOf('packages/shared/src/schema.ts'),
    );
    expect(indexOf('packages/shared/src/schema.ts')).toBeLessThan(
      indexOf('packages/backend/src/contract.ts'),
    );
    expect(indexOf('packages/shared/src/barrel-leaf.ts')).toBeLessThan(
      indexOf('packages/backend/src/contract.ts'),
    );
    expect(indexOf('packages/shared/src/sub/util.ts')).toBeLessThan(
      indexOf('packages/backend/src/contract.ts'),
    );
    expect(indexOf('packages/shared/src/esm.mts')).toBeLessThan(
      indexOf('packages/backend/src/contract.ts'),
    );
    expect(indexOf('packages/backend/src/nested/index.ts')).toBeLessThan(
      indexOf('packages/backend/src/helper.ts'),
    );
    expect(indexOf('packages/backend/src/helper.ts')).toBeLessThan(
      indexOf('packages/backend/src/contract.ts'),
    );
    expect(result.brokenCycles).toEqual([]);
    expect(
      result.warnings.some(
        (w) =>
          w.code === 'parse-failed' && w.path === 'packages/backend/src/syntax-error.ts',
      ),
    ).toBe(true);
    expect(
      result.warnings.some(
        (w) =>
          w.code === 'workspace-manifest-unreadable' &&
          w.path === 'packages/broken-pkg/package.json',
      ),
    ).toBe(true);
  });

  test('breaks type-only cycles before runtime cycles and handles pure runtime cycles deterministically', async () => {
    const checkoutRoot = await temp('batch-order-cycles-');
    const typeCycleSources: Record<string, string> = {
      'src/a.ts':
        "import { b } from './b.ts';\nexport interface A { v: number }\nexport const a = b + 1;\n",
      'src/b.ts':
        "import type { A } from './a.ts';\nexport const b = 1;\nexport type B = A;\n",
    };

    const typeResult = await orderBatchWritePaths({
      paths: ['src/a.ts', 'src/b.ts'],
      checkoutRoot,
      readSource: async (rel) => typeCycleSources[rel] ?? null,
    });
    expect(typeResult.writeOrder).toEqual(['src/b.ts', 'src/a.ts']);
    expect(typeResult.brokenCycles).toEqual([
      {
        from: 'src/b.ts',
        to: 'src/a.ts',
        specifier: './a.ts',
        edgeKind: 'type-only',
        cycle: ['src/b.ts', 'src/a.ts', 'src/b.ts'],
      },
    ]);

    const runtimeCycleSources: Record<string, string> = {
      'src/x.ts': "import { y } from './y.ts';\nexport const x = () => y;\n",
      'src/y.ts': "import { x } from './x.ts';\nexport const y = () => x;\n",
    };
    const runtimeResult = await orderBatchWritePaths({
      paths: ['src/x.ts', 'src/y.ts'],
      checkoutRoot,
      readSource: async (rel) => runtimeCycleSources[rel] ?? null,
    });
    expect(runtimeResult.writeOrder).toHaveLength(2);
    expect(runtimeResult.brokenCycles).toHaveLength(1);
    expect(runtimeResult.brokenCycles[0]?.edgeKind).toBe('runtime');

    // Workspace string exports, condition-only exports, unscoped main fallback, workspaces.packages object, jsx/cjs swaps, mixed runtime+type edge.
    const extraRoot = await temp('batch-order-extra-');
    await writeBatchTree(extraRoot, {
      'package.json': JSON.stringify({
        name: 'extra-mono',
        workspaces: { packages: ['libs/*', 'direct-pkg'] },
      }),
      'libs/string-exp/package.json': JSON.stringify({
        name: 'string-exp',
        exports: './src/entry.ts',
      }),
      'libs/cond-exp/package.json': JSON.stringify({
        name: '@acme/cond',
        exports: { import: ['./src/entry.ts'] },
      }),
      'direct-pkg/package.json': JSON.stringify({
        name: 'direct-lib',
        main: './src/main.ts',
      }),
    });
    const extraSources: Record<string, string> = {
      'libs/string-exp/src/entry.ts': 'export const s = 1;\n',
      'libs/cond-exp/src/entry.ts': 'export const c = 2;\n',
      'direct-pkg/src/main.ts': 'export const d = 3;\n',
      'app/view.tsx': 'export const View = () => null;\n',
      'app/common.cts': 'export const common = 1;\n',
      'app/index.ts': [
        "import { s } from 'string-exp';",
        "import type { c as CType } from '@acme/cond';",
        "import { c } from '@acme/cond';",
        "import { d } from 'direct-lib';",
        "import { View } from './view.jsx#frag';",
        "import { common } from './common.cjs';",
        'export type UseC = CType;',
        'export const app = [s, c, d, View, common];',
      ].join('\n'),
    };
    const extraOrder = await orderBatchWritePaths({
      paths: Object.keys(extraSources),
      checkoutRoot: extraRoot,
      readSource: async (rel) => extraSources[rel] ?? null,
    });
    const appIdx = extraOrder.writeOrder.indexOf('app/index.ts');
    for (const dep of [
      'libs/string-exp/src/entry.ts',
      'libs/cond-exp/src/entry.ts',
      'direct-pkg/src/main.ts',
      'app/view.tsx',
      'app/common.cts',
    ]) {
      expect(extraOrder.writeOrder.indexOf(dep)).toBeLessThan(appIdx);
    }

    const emptyOrder = await orderBatchWritePaths({
      paths: [],
      checkoutRoot: extraRoot,
      readSource: async () => null,
    });
    expect(emptyOrder).toEqual({ writeOrder: [], brokenCycles: [], warnings: [] });
  });

  test('upgrades a transitive barrel dependency from type-only to runtime when re-exported by both', async () => {
    const checkoutRoot = await temp('batch-order-barrel-upgrade-');
    await writeBatchTree(checkoutRoot, {
      'src/barrel.ts': [
        "export type { Z } from './sub.ts';",
        "export { bar } from './sub.ts';",
      ].join('\n'),
      'src/sub.ts': [
        "export type { Z } from './z.ts';",
        "export { bar } from './z.ts';",
      ].join('\n'),
    });

    /* Alphabetically src/a.ts < src/z.ts: only upgrading z -> a to runtime keeps src/z.ts before src/a.ts. */
    const sources: Record<string, string> = {
      'src/a.ts': [
        "import { bar } from './barrel.ts';",
        'export interface A { id: string }',
        'export const a = bar;',
      ].join('\n'),
      'src/z.ts': [
        "import type { A } from './a.ts';",
        'export const bar = 1;',
        'export type Z = A;',
      ].join('\n'),
    };

    const result = await orderBatchWritePaths({
      paths: ['src/a.ts', 'src/z.ts'],
      checkoutRoot,
      readSource: async (rel) => sources[rel] ?? null,
    });

    expect(result.writeOrder).toEqual(['src/z.ts', 'src/a.ts']);
    expect(result.brokenCycles).toEqual([
      {
        from: 'src/z.ts',
        to: 'src/a.ts',
        specifier: './a.ts',
        edgeKind: 'type-only',
        cycle: ['src/z.ts', 'src/a.ts', 'src/z.ts'],
      },
    ]);
  });
});
