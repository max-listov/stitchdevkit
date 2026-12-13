import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  assertNoUndeclaredSdkImports,
  findUndeclaredSdkImports,
} from '../src/consumer-update/application-imports.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();
const PINS = { zod: '4.6.5', stitchkit: '0.109.1', ky: '2.1.0' };

async function put(root: string, files: Record<string, string>) {
  for (const [relative, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), text);
  }
}

async function application(files: Record<string, string>) {
  const root = await tempRoot('application-imports-');
  await requireProcess(['git', 'init', '-q'], root);
  await put(root, files);
  return root;
}

const scan = (root: string) =>
  findUndeclaredSdkImports({ consumerRoot: root, sdkDependencies: PINS });

test('an import of an SDK dependency with no declaration is found, with the version that stood', async () => {
  const root = await application({
    'package.json': JSON.stringify({ name: 'app', dependencies: { ky: '2.0.0' } }),
    'src/a.ts':
      "import { z } from 'zod';\nimport { serve } from 'stitchkit/server';\nimport ky from 'ky';\nimport { readFile } from 'node:fs/promises';\n",
    'src/b.tsx': "export const lazy = () => import('zod');\n",
    'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.5.4' }),
  });
  expect(await scan(root)).toEqual({
    undeclared: [
      {
        boundary: 'package.json',
        package: 'stitchkit',
        files: ['src/a.ts'],
        stood: null,
      },
      {
        boundary: 'package.json',
        package: 'zod',
        files: ['src/a.ts', 'src/b.tsx'],
        stood: '4.5.4',
      },
    ],
    unjudged: [],
    judged: true,
  });
});

test('the finding is one blocking refusal that names the edit', async () => {
  const root = await application({
    'package.json': JSON.stringify({ name: 'app' }),
    'src/a.ts': "import { z } from 'zod';\n",
    'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.5.4' }),
  });
  expect(() =>
    assertNoUndeclaredSdkImports({ undeclared: [], unjudged: [], judged: true }),
  ).not.toThrow();
  let refusal: unknown;
  try {
    assertNoUndeclaredSdkImports(await scan(root));
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(Error);
  expect(refusal instanceof Error && refusal.message).toBe(
    'devkit-application-undeclared-import: package.json imports zod in 1 file(s) (src/a.ts) without declaring it (the import is code of the project, not one made on its behalf by stitchdevkit, which installs its own copy); declare zod@4.5.4, or, if src/a.ts is a document, a measurement or other data and not application code, declare its root in .passport.json layout.documentationRoots',
  );
  const many = Array.from({ length: 7 }, (_, index) => ({
    boundary: 'package.json',
    package: `p${index}`,
    files: ['a.ts'],
    stood: null,
  }));
  expect(() =>
    assertNoUndeclaredSdkImports({ undeclared: many, unjudged: [], judged: true }),
  ).toThrow('; and 2 more');
});

test('a declaration in the boundary, a dev section, or the workspace root that installs it settles the import', async () => {
  const root = await application({
    'package.json': JSON.stringify({
      name: 'app',
      workspaces: ['packages/*'],
      devDependencies: { zod: '4.5.4' },
    }),
    'packages/member/package.json': JSON.stringify({
      name: 'member',
      dependencies: { ky: '2.1.0' },
    }),
    'packages/member/src/a.ts':
      "import { z } from 'zod';\nimport ky from 'ky';\nimport { serve } from 'stitchkit';\n",
    'tools/standalone/package.json': JSON.stringify({ name: 'standalone' }),
    'tools/standalone/a.ts': "import { z } from 'zod';\n",
  });
  const found = await scan(root);
  // The member is covered by the root that installs it; the standalone tool is its own installation.
  expect(found.undeclared.map((entry) => `${entry.boundary}:${entry.package}`)).toEqual([
    'packages/member/package.json:stitchkit',
    'tools/standalone/package.json:zod',
  ]);
});

test('imports erased before run time, ignored paths, node_modules and declaration files are not asked about', async () => {
  const root = await application({
    '.gitignore': 'build/\n',
    'package.json': JSON.stringify({ name: 'app' }),
    'src/types.ts': "import type { z } from 'zod';\nexport type Schema = z.ZodString;\n",
    'src/declarations.d.ts': "import { z } from 'zod';\n",
    'build/out.js': "import { z } from 'zod';\n",
    'node_modules/dep/index.js': "import { z } from 'zod';\n",
    'notes.md': "import { z } from 'zod';\n",
  });
  expect(await scan(root)).toEqual({ undeclared: [], unjudged: [], judged: true });
});

test('only what Git keeps is the application: a cache the repository ignores, and a directory with no repository, are not scanned as code', async () => {
  const kept = await application({
    '.gitignore': 'install-cache/\n',
    'package.json': JSON.stringify({ name: 'app' }),
    'install-cache/zod@4.6.5/package.json': JSON.stringify({ name: 'zod' }),
    'install-cache/zod@4.6.5/index.js': "import ky from 'ky';\n",
  });
  expect(await scan(kept)).toEqual({ undeclared: [], unjudged: [], judged: true });

  // The same files with no repository around them: nothing says which are the application's.
  const bare = await tempRoot('application-imports-bare-');
  await put(bare, {
    'package.json': JSON.stringify({ name: 'app' }),
    'src/a.ts': "import { z } from 'zod';\n",
  });
  expect(await scan(bare)).toEqual({ undeclared: [], unjudged: [], judged: false });
});

/** A repository whose Git refuses is not a directory without one: the check fails rather than judging nothing. */
test('a refusal of Git is a failed check, not an unjudged tree', async () => {
  const root = await application({
    'package.json': JSON.stringify({ name: 'app' }),
    'src/a.ts': "import { z } from 'zod';\n",
  });
  await requireProcess(['git', 'add', '.'], root);
  await writeFile(path.join(root, '.git/index'), 'not an index');
  await expect(scan(root)).rejects.toThrow('git-list-files-failed');
});

test('a file that is not valid source is reported as not judged, never as clean', async () => {
  const root = await application({
    'package.json': JSON.stringify({ name: 'app' }),
    'src/broken.ts': "import { z } from 'zod'\nexport const = ;\n",
  });
  const found = await scan(root);
  expect(found.unjudged).toEqual(['src/broken.ts']);
  expect(found.undeclared).toEqual([]);
});

test('an install plan and the doctor refuse the undeclared import and accept the declared one', async () => {
  const fixture = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE, {
    zod: '4.6.5',
  });
  await put(fixture.consumerRoot, {
    'src/app.ts': "import { z } from 'zod';\nexport { z };\n",
  });
  await expect(createConsumerInstallPlan(fixture)).rejects.toThrow(
    'devkit-application-undeclared-import: package.json imports zod in 1 file(s) (src/app.ts) without declaring it (the import is code of the project, not one made on its behalf by stitchdevkit, which installs its own copy); declare zod, or, if src/app.ts is a document, a measurement or other data and not application code, declare its root in .passport.json layout.documentationRoots',
  );
  const manifest = path.join(fixture.consumerRoot, 'package.json');
  await writeFile(
    manifest,
    JSON.stringify({ name: 'fixture', private: true, dependencies: { zod: '4.5.4' } }),
  );
  // The declared 4.5.4 is the application's choice and differs from the SDK's 4.6.5: nothing is refused.
  expect((await applyPlanUnderTest(await createConsumerInstallPlan(fixture))).mode).toBe(
    'applied',
  );
  const installed = JSON.parse(await readFile(manifest, 'utf8'));
  delete installed.dependencies.zod;
  await writeFile(manifest, JSON.stringify(installed));
  const sdk = (
    await doctorConsumer({
      root: fixture.consumerRoot,
      publicKeyPem: fixture.binding.publicKeyPem,
    })
  ).checks.find((check) => check.id === 'sdk-dependencies');
  expect(sdk).toMatchObject({ status: 'failed', blocking: true });
  expect(sdk?.detail).toContain('package.json imports zod in 1 file(s) (src/app.ts)');
});

/*
 * A repository keeps documents, measurements and one-off reproductions beside its code, and Git
 * does not say which of them an application holds. The repository says so in its passport, in the
 * documentation roots its other tools already read; nothing declared means nothing excluded.
 */
const passport = (documentationRoots: string[]) =>
  JSON.stringify({
    schemaVersion: 1,
    identity: { repositoryId: 'acme/shop', project: 'shop', policy: 'own-private' },
    layout: { documentationRoots },
  });
const REPRO = "import { z } from 'zod';\nexport const probe = z.string();\n";

test('a reproduction under a declared documentation root is not application code, the same file under src is', async () => {
  const root = await application({
    'package.json': JSON.stringify({ name: 'shop' }),
    '.passport.json': passport(['data/docs']),
    'data/docs/measurements/2026-09-08-latency/repro.ts': REPRO,
    'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.5.4' }),
  });
  expect((await scan(root)).undeclared).toEqual([]);
  await put(root, { 'packages/app/src/probe.ts': REPRO });
  expect((await scan(root)).undeclared).toMatchObject([
    { package: 'zod', files: ['packages/app/src/probe.ts'] },
  ]);
});

test('without a declaration the same file under data/docs is still refused', async () => {
  const root = await application({
    'package.json': JSON.stringify({ name: 'shop' }),
    'data/docs/measurements/2026-09-08-latency/repro.ts': REPRO,
    'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.5.4' }),
  });
  expect((await scan(root)).undeclared).toMatchObject([
    { package: 'zod', files: ['data/docs/measurements/2026-09-08-latency/repro.ts'] },
  ]);
  /* A passport that cannot be read declares nothing either. */
  await put(root, { '.passport.json': '{ not json' });
  expect((await scan(root)).undeclared).toHaveLength(1);
});

test('a root pattern with * stands for one whole segment, and the root itself is not a file under it', async () => {
  const root = await application({
    'package.json': JSON.stringify({ name: 'shop' }),
    '.passport.json': passport(['data/projects/*/docs']),
    'data/projects/checkout/docs/repro.ts': REPRO,
    'data/projects/checkout/src/real.ts': REPRO,
    'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.5.4' }),
  });
  expect((await scan(root)).undeclared).toMatchObject([
    { package: 'zod', files: ['data/projects/checkout/src/real.ts'] },
  ]);
});

test('the refusal names both ways out', async () => {
  const root = await application({
    'package.json': JSON.stringify({ name: 'shop' }),
    'src/a.ts': REPRO,
    'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.5.4' }),
  });
  let message = '';
  try {
    assertNoUndeclaredSdkImports(await scan(root));
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain('declare zod@4.5.4');
  expect(message).toContain('layout.documentationRoots');
});

test('a package self-import and workspace-provided packages in the same install root are not undeclared SDK imports', async () => {
  const root = await application({
    'package.json': JSON.stringify({
      name: 'monorepo-root',
      private: true,
      workspaces: ['packages/*'],
    }),
    'packages/core/package.json': JSON.stringify({
      name: 'stitchkit',
      version: '0.142.2',
    }),
    'packages/core/examples/demo.ts':
      "import { serve } from 'stitchkit';\nimport { z } from 'zod';\n",
    'packages/sibling/package.json': JSON.stringify({
      name: '@mono/sibling',
    }),
    'packages/sibling/src/index.ts': "import { serve } from 'stitchkit/server';\n",
    'scripts/smoke.ts': "import { serve } from 'stitchkit';\n",
    'tools/standalone/package.json': JSON.stringify({ name: 'standalone' }),
    'tools/standalone/index.ts': "import { serve } from 'stitchkit';\n",
  });
  const found = await scan(root);
  /* Self-import in packages/core and workspace-provided imports in root/sibling are valid;
   * undeclared zod in packages/core and stitchkit in an outside standalone package still fail. */
  expect(found.undeclared.map((entry) => `${entry.boundary}:${entry.package}`)).toEqual([
    'packages/core/package.json:zod',
    'tools/standalone/package.json:stitchkit',
  ]);
});

test('a valid .passport.json omitting layout.documentationRoots honors the default docs root while absent or malformed passports exclude nothing', async () => {
  const root = await application({
    'package.json': JSON.stringify({ name: 'shop' }),
    '.passport.json': JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'acme/shop', project: 'shop', policy: 'own-private' },
    }),
    'docs/measurements/2026-12-10-latency/repro.ts': REPRO,
    'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.5.4' }),
  });
  expect((await scan(root)).undeclared).toEqual([]);

  /* Code outside docs/ is still checked. */
  await put(root, { 'src/real.ts': REPRO });
  expect((await scan(root)).undeclared).toMatchObject([
    { package: 'zod', files: ['src/real.ts'] },
  ]);

  /* Explicit custom documentationRoots replaces the default rather than unioning with docs/. */
  await put(root, { '.passport.json': passport(['data/docs']) });
  expect((await scan(root)).undeclared).toMatchObject([
    {
      package: 'zod',
      files: ['docs/measurements/2026-12-10-latency/repro.ts', 'src/real.ts'],
    },
  ]);

  /* A repository without .passport.json excludes nothing, even under docs/. */
  const noPassport = await application({
    'package.json': JSON.stringify({ name: 'shop' }),
    'docs/measurements/2026-12-10-latency/repro.ts': REPRO,
  });
  expect((await scan(noPassport)).undeclared).toMatchObject([
    { package: 'zod', files: ['docs/measurements/2026-12-10-latency/repro.ts'] },
  ]);
});
