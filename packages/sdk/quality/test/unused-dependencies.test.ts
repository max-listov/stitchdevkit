import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  describeUnusedDependencies,
  findUnusedDependencies,
} from '../src/unused-dependencies.ts';

const tempRoot = temporaryRoots();

async function workspace(input: {
  rootScripts?: Record<string, string>;
  rootConfig?: string;
  packages: Record<
    string,
    { manifest: Record<string, unknown>; files?: Record<string, string> }
  >;
}): Promise<string> {
  const root = await tempRoot('unused-deps-');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'workspace', scripts: input.rootScripts ?? {} }),
  );
  if (input.rootConfig !== undefined) {
    await writeFile(path.join(root, 'next.config.ts'), input.rootConfig);
  }
  for (const [name, spec] of Object.entries(input.packages)) {
    const directory = path.join(root, 'packages', name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name, ...spec.manifest }),
    );
    for (const [file, contents] of Object.entries(spec.files ?? {})) {
      const target = path.join(directory, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, contents);
    }
  }
  return root;
}

const only = (reports: Awaited<ReturnType<typeof findUnusedDependencies>>) =>
  reports.flatMap((report) => report.unused.map((entry) => entry.dependency));

/*
 * This check lived as a copied script in four consumers, three byte-identical
 * and one drifted — the drift being a formatter rather than a decision. Four
 * copies answer one question four times and none of them is the original, so
 * the heuristics were ported unchanged and are pinned here instead: what counts
 * as "used" is now a decision this package makes once, in public, with tests.
 */
describe('dependencies nothing appears to use', () => {
  test('an imported dependency is used and an unmentioned one is not', async () => {
    const root = await workspace({
      packages: {
        app: {
          manifest: { dependencies: { used: '1.0.0', forgotten: '1.0.0' } },
          files: { 'src/index.ts': "import { thing } from 'used';\nexport { thing };\n" },
        },
      },
    });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([
      'forgotten',
    ]);
  });

  /* A subpath import is the package: `react/jsx-runtime` uses `react`. */
  test('a subpath import counts for the package it belongs to', async () => {
    const root = await workspace({
      packages: {
        app: {
          manifest: { dependencies: { react: '1.0.0' } },
          files: { 'src/a.ts': "import 'react/jsx-runtime';\n" },
        },
      },
    });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([]);
  });

  /*
   * A CLI is never imported. Left out, this check would report every tool a
   * project runs from its scripts — the noise that makes a check ignored.
   */
  test('a tool named only in a script or a root config is used', async () => {
    const root = await workspace({
      rootScripts: { lint: 'biome check .' },
      rootConfig: "export default { plugins: ['babel-plugin-react-compiler'] };\n",
      packages: {
        app: {
          manifest: {
            devDependencies: { biome: '1.0.0', 'babel-plugin-react-compiler': '1.0.0' },
          },
        },
      },
    });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([]);
  });

  /* A framework pulls peers nobody imports; calling those unused is wrong. */
  test('implicit peers of a declared host are used', async () => {
    const root = await workspace({
      packages: {
        app: {
          manifest: {
            dependencies: { next: '1.0.0', react: '1.0.0', 'react-dom': '1.0.0' },
          },
          /* The host is imported; only its peers are excused, and only they. */
          files: {
            'src/page.tsx': "import Link from 'next/link';\nexport default Link;\n",
          },
        },
      },
    });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([]);
  });

  test('a workspace link is used by being declared', async () => {
    const root = await workspace({
      packages: { app: { manifest: { dependencies: { '@w/shared': 'workspace:*' } } } },
    });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([]);
  });

  /*
   * Types are backed by their runtime package anywhere in the workspace, not
   * only in the package declaring them — otherwise a shared runtime dependency
   * makes its own types look unused.
   */
  test('types are backed by a sibling runtime package, and unbacked types are not', async () => {
    const root = await workspace({
      packages: {
        app: {
          manifest: {
            devDependencies: { '@types/lodash': '1.0.0', '@types/ghost': '1.0.0' },
          },
        },
        lib: {
          manifest: { dependencies: { lodash: '1.0.0' } },
          /* The sibling really uses it; this test is about the types, not it. */
          files: {
            'src/index.ts': "import lodash from 'lodash';\nexport default lodash;\n",
          },
        },
      },
    });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([
      '@types/ghost',
    ]);
  });

  test('a package declaring nothing reports nothing rather than failing', async () => {
    const root = await workspace({ packages: { app: { manifest: {} } } });
    const reports = await findUnusedDependencies({ workspaceRoot: root });
    expect(reports).toMatchObject([{ declared: 0, unused: [] }]);
    expect(describeUnusedDependencies(reports)).toContain('none unused');
  });
});

/*
 * The extensions are the check, not a detail of it.
 *
 * A dependency named only inside a schema or a `.mts` module is invisible to a
 * scanner that does not read those files, and it is reported as unused —
 * confidently and wrongly. This was found by comparing the port against the
 * script it replaced on a real workspace: they disagreed on exactly one
 * dependency, named only in a Prisma schema, because the extension list had
 * been transcribed from output that cut it short.
 */
describe('files the scan must read', () => {
  test('a dependency named only in a schema is used', async () => {
    const root = await workspace({
      packages: {
        db: {
          manifest: { devDependencies: { 'schema-only-generator': '1.0.0' } },
          files: {
            'schema.prisma':
              'generator json {\n  provider = "schema-only-generator"\n}\n',
          },
        },
      },
    });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([]);
  });

  test('a dependency imported only from a .mts or .cts module is used', async () => {
    const root = await workspace({
      packages: {
        app: {
          manifest: { dependencies: { 'esm-only': '1.0.0', 'cjs-only': '1.0.0' } },
          files: {
            'src/a.mts': "import 'esm-only';\n",
            'src/b.cts': "require('cjs-only');\n",
          },
        },
      },
    });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([]);
  });
});

describe('a dependency used as a command or only by the root', () => {
  /* A package installed as a command is written in node_modules with its own bin. */
  async function installed(root: string, name: string, bin: unknown) {
    const directory = path.join(root, 'node_modules', name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, bin }));
  }

  test('a command a dependency installs, run from a script, uses it; a real orphan is still found', async () => {
    const root = await workspace({
      packages: {
        app: {
          manifest: {
            scripts: { check: 'bunx tsc --noEmit', desktop: 'tauri build' },
            devDependencies: {
              typescript: '7.0.2',
              '@tauri-apps/cli': '2.0.0',
              forgotten: '1.0.0',
            },
          },
        },
      },
    });
    await installed(root, 'typescript', { tsc: 'bin/tsc', tsserver: 'bin/tsserver' });
    await installed(root, '@tauri-apps/cli', { tauri: 'tauri.js' });
    await installed(root, 'forgotten', { forgotten: 'bin/forgotten' });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([
      'forgotten',
    ]);
  });

  test('a package read by its installed path is used, and a neighbour of a longer name is not', async () => {
    const root = await workspace({
      packages: {
        app: {
          manifest: {
            devDependencies: {
              '@acme/icons': '1.0.0',
              '@acme/icons-extra': '1.0.0',
              glyphs: '1.0.0',
            },
          },
          files: {
            'scripts/build.ts':
              "const ICONS = join(ROOT, 'node_modules/@acme/icons/es');\nconst DIR = `./node_modules/glyphs`;\n",
          },
        },
      },
    });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([
      '@acme/icons-extra',
    ]);
  });

  test('a command named only as part of a longer word is not a use', async () => {
    const root = await workspace({
      packages: {
        app: {
          manifest: {
            scripts: { check: 'bun run tscheck' },
            devDependencies: { typescript: '7.0.2' },
          },
        },
      },
    });
    await installed(root, 'typescript', { tsc: 'bin/tsc' });
    expect(only(await findUnusedDependencies({ workspaceRoot: root }))).toEqual([
      'typescript',
    ]);
  });

  test('a dependency imported only by the workspace root is named as misplaced, not unused', async () => {
    const root = await workspace({
      packages: { agent: { manifest: { dependencies: { '@scope/tool': '1.0.0' } } } },
    });
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await writeFile(
      path.join(root, 'scripts/release.ts'),
      "import { run } from '@scope/tool';\nawait run();\n",
    );
    const reports = await findUnusedDependencies({ workspaceRoot: root });
    expect(only(reports)).toEqual([]);
    expect(reports[0]?.usedByRoot).toEqual(['@scope/tool']);
    expect(describeUnusedDependencies(reports)).toContain(
      '@scope/tool — imported only by the workspace root: declare it there',
    );
  });

  test('a dependency imported only by another workspace is unused here, not the root’s', async () => {
    const root = await workspace({
      packages: { agent: { manifest: { dependencies: { '@scope/tool': '1.0.0' } } } },
    });
    await mkdir(path.join(root, 'apps/web/src'), { recursive: true });
    await writeFile(path.join(root, 'apps/web/package.json'), '{"name":"web"}');
    await writeFile(
      path.join(root, 'apps/web/src/index.ts'),
      "import { run } from '@scope/tool';\nawait run();\n",
    );
    const reports = await findUnusedDependencies({ workspaceRoot: root });
    expect(only(reports)).toEqual(['@scope/tool']);
    expect(reports[0]?.usedByRoot).toEqual([]);
  });
});
