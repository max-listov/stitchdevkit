import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runUnprivileged } from '../../../test/fixtures/as-unprivileged.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { BatchLandReportSchema } from '../src/batch-land/contract.ts';
import { landPreparedBatch } from '../src/batch-land/land.ts';
import { prepareBatchLandManifest } from '../src/batch-land/prepare.ts';
import {
  BatchLandDevStandDeclarationSchema,
  DESKTOP_DEV_STACK_FILE,
  DEV_STAND_DECLARATION_FILE,
} from '../src/batch-land/stand-contract.ts';
import { writeBatchTree } from './fixtures/batch-land-helpers.ts';

const temp = temporaryRoots();
const BATCH_LAND_INDEX = Bun.resolveSync('../src/batch-land/index.ts', import.meta.dir);

const UnprivilegedProbeSchema = z.strictObject({
  status: z.string(),
  code: z.string().nullable(),
  path: z.string().nullable(),
  detail: z.string().nullable(),
});

describe('batch-land stand declaration fail-closed refusals', () => {
  test('schema rejects empty stands, trailing slashes, duplicate restartPaths and duplicate stand entries', () => {
    expect(
      BatchLandDevStandDeclarationSchema.safeParse({
        schema: 'devkit-dev-stand/v1',
        stands: [],
      }).success,
    ).toBe(false);
    expect(
      BatchLandDevStandDeclarationSchema.safeParse({
        schema: 'devkit-dev-stand/v1',
        stands: [
          {
            kind: 'desktop-dev',
            module: 'scripts/stack.ts',
            restartPaths: [{ path: 'shells/desktop/', restarts: 'trailing slash' }],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      BatchLandDevStandDeclarationSchema.safeParse({
        schema: 'devkit-dev-stand/v1',
        stands: [
          {
            kind: 'desktop-dev',
            module: 'scripts/stack.ts',
            restartPaths: [
              { path: 'shells/desktop', restarts: 'one' },
              { path: 'shells/desktop', restarts: 'duplicate' },
            ],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      BatchLandDevStandDeclarationSchema.safeParse({
        schema: 'devkit-dev-stand/v1',
        stands: [
          { kind: 'desktop-dev', module: 'scripts/stack.ts' },
          { kind: 'desktop-dev', module: 'scripts/stack.ts' },
        ],
      }).success,
    ).toBe(false);
  });

  test('fails closed with stand-declaration-invalid and zero writes on corrupt, symlinked, missing, throwing, ambiguous or unreadable declarations', async () => {
    const work = await temp('batch-land-stand-refusals-');
    const lockDir = path.join(work, 'locks');

    const runInvalidCase = async (
      name: string,
      setup: (checkout: string) => Promise<void>,
      expectedPath: string,
    ) => {
      const checkout = path.join(work, `checkout-${name}`);
      const staged = path.join(work, `staged-${name}`);
      await writeBatchTree(checkout, { 'src/app.ts': 'export const x = 1;\n' });
      await writeBatchTree(staged, { 'src/app.ts': 'export const x = 2;\n' });
      await setup(checkout);
      const { manifest } = await prepareBatchLandManifest({
        checkoutRoot: checkout,
        stagedRoot: staged,
      });
      const report = await landPreparedBatch({
        checkoutRoot: checkout,
        stagedRoot: staged,
        manifest,
        lock: { lockDir },
      });
      expect(BatchLandReportSchema.parse(report).status, name).toBe('refused');
      expect(report.refusals[0]?.code, name).toBe('stand-declaration-invalid');
      expect(report.refusals[0]?.path, name).toBe(expectedPath);
      expect(await readFile(path.join(checkout, 'src/app.ts'), 'utf8'), name).toBe(
        'export const x = 1;\n',
      );
    };

    await runInvalidCase(
      'bad-json',
      async (checkout) => {
        await writeBatchTree(checkout, {
          [DEV_STAND_DECLARATION_FILE]: '{not-json\n',
        });
      },
      DEV_STAND_DECLARATION_FILE,
    );

    await runInvalidCase(
      'wrong-schema',
      async (checkout) => {
        await writeBatchTree(checkout, {
          [DEV_STAND_DECLARATION_FILE]: JSON.stringify({
            schema: 'unknown/v9',
            stands: [],
          }),
        });
      },
      DEV_STAND_DECLARATION_FILE,
    );

    await runInvalidCase(
      'symlink-decl',
      async (checkout) => {
        const outside = path.join(work, 'outside-stand.json');
        await writeFile(
          outside,
          JSON.stringify({
            schema: 'devkit-dev-stand/v1',
            stands: [{ kind: 'desktop-dev', module: 'stack.ts' }],
          }),
        );
        await mkdir(path.join(checkout, '.devkit'), { recursive: true });
        await symlink(outside, path.join(checkout, DEV_STAND_DECLARATION_FILE));
      },
      DEV_STAND_DECLARATION_FILE,
    );

    await runInvalidCase(
      'symlink-auto',
      async (checkout) => {
        const outside = path.join(work, 'outside-stack.ts');
        await writeFile(outside, 'export default {};\n');
        await symlink(outside, path.join(checkout, DESKTOP_DEV_STACK_FILE));
      },
      DESKTOP_DEV_STACK_FILE,
    );

    await runInvalidCase(
      'missing-module',
      async (checkout) => {
        await writeBatchTree(checkout, {
          [DEV_STAND_DECLARATION_FILE]: JSON.stringify({
            schema: 'devkit-dev-stand/v1',
            stands: [{ kind: 'desktop-dev', module: 'scripts/missing-stack.ts' }],
          }),
        });
      },
      'scripts/missing-stack.ts',
    );

    await runInvalidCase(
      'symlink-module',
      async (checkout) => {
        const outside = path.join(work, 'outside-mod.ts');
        await writeFile(outside, 'export default {};\n');
        await writeBatchTree(checkout, {
          [DEV_STAND_DECLARATION_FILE]: JSON.stringify({
            schema: 'devkit-dev-stand/v1',
            stands: [{ kind: 'desktop-dev', module: 'scripts/stack.ts' }],
          }),
        });
        await mkdir(path.join(checkout, 'scripts'), { recursive: true });
        await symlink(outside, path.join(checkout, 'scripts/stack.ts'));
      },
      'scripts/stack.ts',
    );

    await runInvalidCase(
      'throwing-module',
      async (checkout) => {
        await writeBatchTree(checkout, {
          [DEV_STAND_DECLARATION_FILE]: JSON.stringify({
            schema: 'devkit-dev-stand/v1',
            stands: [{ kind: 'desktop-dev', module: 'scripts/throws.ts' }],
          }),
          'scripts/throws.ts': 'throw new Error("broken stand module");\n',
        });
      },
      'scripts/throws.ts',
    );

    await runInvalidCase(
      'missing-export',
      async (checkout) => {
        await writeBatchTree(checkout, {
          [DEV_STAND_DECLARATION_FILE]: JSON.stringify({
            schema: 'devkit-dev-stand/v1',
            stands: [
              {
                kind: 'desktop-dev',
                module: 'scripts/empty.ts',
                export: 'missingStack',
              },
            ],
          }),
          'scripts/empty.ts': 'export const other = 1;\n',
        });
      },
      'scripts/empty.ts',
    );

    await runInvalidCase(
      'ambiguous-exports',
      async (checkout) => {
        await writeBatchTree(checkout, {
          [DEV_STAND_DECLARATION_FILE]: JSON.stringify({
            schema: 'devkit-dev-stand/v1',
            stands: [{ kind: 'desktop-dev', module: 'scripts/two-stacks.ts' }],
          }),
          'scripts/two-stacks.ts': [
            'export const alpha = { repositoryRoot: "/tmp", productName: "A", manager: { kind: "launchd", label: "com.example.a", plistPath: "/tmp/a.plist" }, viteCommand: ["vite"] };',
            'export const beta = { repositoryRoot: "/tmp", productName: "B", manager: { kind: "launchd", label: "com.example.b", plistPath: "/tmp/b.plist" }, viteCommand: ["vite"] };',
            '',
          ].join('\n'),
        });
      },
      'scripts/two-stacks.ts',
    );

    await runInvalidCase(
      'invalid-stack-shape',
      async (checkout) => {
        await writeBatchTree(checkout, {
          [DEV_STAND_DECLARATION_FILE]: JSON.stringify({
            schema: 'devkit-dev-stand/v1',
            stands: [{ kind: 'desktop-dev', module: 'scripts/bad-shape.ts' }],
          }),
          'scripts/bad-shape.ts': 'export default { productName: "Broken" };\n',
        });
      },
      'scripts/bad-shape.ts',
    );

    /* Unreadable .devkit/dev-stand.json (mode 0o000) refuses fail-closed under an unprivileged account. */
    const unprivRaw = await runUnprivileged(
      [
        "import { chmod, mkdir, writeFile } from 'node:fs/promises';",
        "import path from 'node:path';",
        `import { DEV_STAND_DECLARATION_FILE, landPreparedBatch, prepareBatchLandManifest } from ${JSON.stringify(BATCH_LAND_INDEX)};`,
        "const root = process.env.HOME ?? '.';",
        "const checkout = path.join(root, 'checkout');",
        "const staged = path.join(root, 'staged');",
        "const locks = path.join(root, 'locks');",
        "await mkdir(path.join(checkout, '.devkit'), { recursive: true });",
        "await mkdir(path.join(checkout, 'src'), { recursive: true });",
        "await mkdir(path.join(staged, 'src'), { recursive: true });",
        "await writeFile(path.join(checkout, 'src/a.ts'), 'export const a = 1;\\n');",
        "await writeFile(path.join(staged, 'src/a.ts'), 'export const a = 2;\\n');",
        'await writeFile(path.join(checkout, \'stack.ts\'), \'export default { repositoryRoot: "/tmp", productName: "App", manager: { kind: "launchd", label: "com.example.app", plistPath: "/tmp/app.plist" }, viteCommand: ["vite"], lockfiles: [] };\\n\');',
        'const decl = path.join(checkout, DEV_STAND_DECLARATION_FILE);',
        'await writeFile(decl, \'{"schema":"devkit-dev-stand/v1","stands":[{"kind":"desktop-dev","module":"stack.ts"}]}\\n\');',
        'await chmod(decl, 0o000);',
        'try {',
        '  const { manifest } = await prepareBatchLandManifest({ checkoutRoot: checkout, stagedRoot: staged });',
        '  const report = await landPreparedBatch({ checkoutRoot: checkout, stagedRoot: staged, manifest, check: true, lock: { lockDir: locks } });',
        '  console.log(JSON.stringify({ status: report.status, code: report.refusals[0]?.code ?? null, path: report.refusals[0]?.path ?? null, detail: report.refusals[0]?.detail ?? null }));',
        '} finally {',
        '  await chmod(decl, 0o600);',
        '}',
      ].join('\n'),
    );
    const unprivParsed = UnprivilegedProbeSchema.parse(unprivRaw);
    expect(unprivParsed).toMatchObject({
      status: 'refused',
      code: 'stand-declaration-invalid',
      path: DEV_STAND_DECLARATION_FILE,
    });
    expect(unprivParsed.detail).toContain('failed to read');
  });
});
