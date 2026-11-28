import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findImportBoundaryViolations } from '../src/import-boundary.ts';

const tempRoot = temporaryRoots();

async function workspaceFixture() {
  const root = await tempRoot('devkit-import-boundary-');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'fixture-root',
      workspaces: ['packages/*'],
      devDependencies: { typescript: '5.0.0' },
    }),
  );
  await mkdir(join(root, 'packages/backend/src'), { recursive: true });
  await writeFile(
    join(root, 'packages/backend/package.json'),
    JSON.stringify({ name: '@fixture/backend', dependencies: { zod: '4.0.0' } }),
  );
  await mkdir(join(root, 'packages/shared/src'), { recursive: true });
  await writeFile(
    join(root, 'packages/shared/package.json'),
    JSON.stringify({ name: '@fixture/shared', dependencies: {} }),
  );
  return root;
}

describe('import boundary guard', () => {
  test('flags an undeclared bare import and accepts every legal shape', async () => {
    const root = await workspaceFixture();
    await writeFile(
      join(root, 'packages/backend/src/legal.ts'),
      `
        import { z } from 'zod';
        import sub from 'zod/v4';
        import type { infer as Infer } from 'zod';
        import ts from 'typescript';
        import { shared } from '@fixture/shared';
        import { local } from './local';
        import { createHash } from 'node:crypto';
        import { readFileSync } from 'fs';
        import { file } from 'bun:test';
        const dynamic = await import('zod');
        const required = require('zod');
        export { z, sub, Infer, ts, shared, local, createHash, readFileSync, file, dynamic, required };
      `,
    );
    await writeFile(
      join(root, 'packages/backend/src/local.ts'),
      'export const local = 1;\n',
    );
    await writeFile(
      join(root, 'packages/backend/src/phantom.ts'),
      `import next from 'next';\nexport { next };\n`,
    );
    await writeFile(
      join(root, 'packages/backend/src/phantom-dynamic.ts'),
      `export const page = await import('react-dom/server');\n`,
    );

    const violations = await findImportBoundaryViolations([join(root, 'packages')]);
    const named = violations.map((violation) => violation.packageName).sort();
    expect(named).toEqual(['next', 'react-dom']);
    const phantom = violations.find((violation) => violation.packageName === 'next');
    expect(phantom?.manifest).toBe(join(root, 'packages/backend/package.json'));
    expect(phantom?.line).toBe(1);
  });

  test('a root-declared dependency satisfies a package file, and vice versa never', async () => {
    const root = await workspaceFixture();
    /* typescript lives only in the workspace root: hoisted, installable. */
    await writeFile(
      join(root, 'packages/shared/src/uses-root.ts'),
      `import ts from 'typescript';\nexport { ts };\n`,
    );
    /* zod lives only in backend: shared importing it is the phantom class. */
    await writeFile(
      join(root, 'packages/shared/src/uses-sibling-dep.ts'),
      `import { z } from 'zod';\nexport { z };\n`,
    );
    const violations = await findImportBoundaryViolations([
      join(root, 'packages/shared'),
    ]);
    expect(violations.map((violation) => violation.packageName)).toEqual(['zod']);
  });

  test('resolves TypeScript aliases and still catches a real scoped package', async () => {
    const root = await workspaceFixture();
    /* The consumer shape: aliases with no baseUrl, inherited through extends. */
    await writeFile(
      join(root, 'tsconfig.json'),
      `{
        // A comment and a trailing comma: tsconfig is JSONC.
        "compilerOptions": { "strict": true, },
      }`,
    );
    await writeFile(
      join(root, 'packages/backend/tsconfig.json'),
      JSON.stringify({
        extends: '../../tsconfig.json',
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
            '@board/*': ['./src/app/[locale]/boards/*'],
            '@config': ['./src/config/index.ts'],
          },
        },
      }),
    );
    await mkdir(join(root, 'packages/backend/src/lib'), { recursive: true });
    await mkdir(join(root, 'packages/backend/src/config'), { recursive: true });
    await mkdir(join(root, 'packages/backend/src/app/[locale]/boards/_hooks'), {
      recursive: true,
    });
    await writeFile(
      join(root, 'packages/backend/src/lib/index.ts'),
      'export const a = 1;\n',
    );
    await writeFile(
      join(root, 'packages/backend/src/config/index.ts'),
      'export const c = 1;\n',
    );
    await writeFile(
      join(root, 'packages/backend/src/app/[locale]/boards/_hooks/use-board.ts'),
      'export const useBoard = () => 1;\n',
    );
    await writeFile(
      join(root, 'packages/backend/src/aliased.ts'),
      `
        import { a } from '@/lib';
        import { useBoard } from '@board/_hooks/use-board';
        import { c } from '@config';
        import { missing } from '@/not-on-disk';
        import { z } from 'zod';
        import { real } from '@scope/undeclared';
        export { a, useBoard, c, missing, z, real };
      `,
    );

    const violations = await findImportBoundaryViolations([
      join(root, 'packages/backend'),
    ]);
    expect(violations.map((violation) => violation.packageName)).toEqual([
      '@scope/undeclared',
    ]);
  });

  test('a type-only import is satisfied by its @types package, a value import is not', async () => {
    const root = await workspaceFixture();
    await writeFile(
      join(root, 'packages/shared/package.json'),
      JSON.stringify({
        name: '@fixture/shared',
        dependencies: { '@types/react': '19.0.0', '@types/telegram-mini-app': '9.0.0' },
      }),
    );
    await writeFile(
      join(root, 'packages/shared/src/types.ts'),
      `
        import type { ReactElement } from 'react';
        import type { WebAppUser } from 'telegram-mini-app';
        export type { ReactElement, WebAppUser };
      `,
    );
    /* Erased at runtime is the whole argument: a value import is still a violation. */
    await writeFile(
      join(root, 'packages/shared/src/runtime.ts'),
      `import { createElement } from 'react';\nimport 'server-only';\nexport { createElement };\n`,
    );
    /* An inline type specifier still emits the import statement. */
    await writeFile(
      join(root, 'packages/shared/src/inline.ts'),
      `import { type Ref } from 'preact';\nexport type { Ref };\n`,
    );

    const violations = await findImportBoundaryViolations([
      join(root, 'packages/shared'),
    ]);
    expect(violations.map((violation) => violation.packageName).sort()).toEqual([
      'preact',
      'react',
      'server-only',
    ]);
  });

  test('a catch-all path mapping does not silence the guard', async () => {
    const root = await workspaceFixture();
    await writeFile(
      join(root, 'packages/backend/tsconfig.json'),
      JSON.stringify({ compilerOptions: { paths: { '*': ['./src/*'] } } }),
    );
    await writeFile(
      join(root, 'packages/backend/src/local-thing.ts'),
      'export const t = 1;\n',
    );
    await writeFile(
      join(root, 'packages/backend/src/uses.ts'),
      `import { t } from 'local-thing';\nimport next from 'next';\nexport { t, next };\n`,
    );

    const violations = await findImportBoundaryViolations([
      join(root, 'packages/backend'),
    ]);
    /* `local-thing` is on disk under the mapping; `next` is not, so it stays a package. */
    expect(violations.map((violation) => violation.packageName)).toEqual(['next']);
  });

  test('baseUrl makes a non-relative import internal without any paths entry', async () => {
    const root = await workspaceFixture();
    await writeFile(
      join(root, 'packages/backend/tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: './src' } }),
    );
    await writeFile(
      join(root, 'packages/backend/src/helpers.ts'),
      'export const h = 1;\n',
    );
    await writeFile(
      join(root, 'packages/backend/src/uses.ts'),
      `import { h } from 'helpers';\nimport next from 'next';\nexport { h, next };\n`,
    );

    const violations = await findImportBoundaryViolations([
      join(root, 'packages/backend'),
    ]);
    expect(violations.map((violation) => violation.packageName)).toEqual(['next']);
  });
});

describe('the import boundary refuses what it cannot read', () => {
  test('a file that cannot be parsed is refused by name, never skipped', async () => {
    const root = await workspaceFixture();
    await writeFile(
      join(root, 'packages/backend/src/fine.ts'),
      "import { z } from 'zod';\nexport { z };\n",
    );
    expect(await findImportBoundaryViolations([join(root, 'packages')])).toEqual([]);
    const broken = join(root, 'packages/backend/src/broken.ts');
    await writeFile(broken, "import { z } from 'zod'\nexport const = ;\n");
    const refusal = await findImportBoundaryViolations([join(root, 'packages')]).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(Error);
    if (!(refusal instanceof Error)) return;
    expect(refusal.message).toBe(`Import boundary cannot read module syntax: ${broken}`);
    expect(refusal.cause).toBeInstanceOf(Error);
  });

  test('the command line exits non-zero and never prints success for a file it cannot parse', async () => {
    const root = await workspaceFixture();
    await writeFile(join(root, 'packages/backend/src/broken.ts'), 'import {\n');
    const cli = join(import.meta.dir, '../src/semantic-cli.ts');
    const result = await runProcess(
      [process.execPath, cli, 'imports', join(root, 'packages')],
      root,
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain('✅');
    expect(result.stderr).toContain('broken.ts');
  });
});
