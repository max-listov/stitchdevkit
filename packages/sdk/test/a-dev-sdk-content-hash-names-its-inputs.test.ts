import { describe, expect, test } from 'bun:test';
import { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runUnprivileged } from '../../../test/fixtures/as-unprivileged.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { computeSdkContentHash } from '../src/dev-sdk/content-hash.ts';
import { defaultDevSdkDir } from '../src/dev-sdk/contract.ts';
import { inspectDevSdkStatus } from '../src/dev-sdk/status.ts';
import { publishDevSdk } from '../src/dev-sdk/store.ts';

const tempRoot = temporaryRoots();
const CONTENT_HASH_MODULE = path.join(import.meta.dir, '../src/dev-sdk/content-hash.ts');

/** An SDK source tree: two sources, a test the product leaves out, a packer and its config. */
async function sdkTree(
  prefix: string,
  overrides: Record<string, string> = {},
): Promise<string> {
  const root = await tempRoot(prefix);
  const files: Record<string, string> = {
    'src/row.ts': 'export type Row = number;\n',
    'src/index.ts': "export * from './row.ts';\n",
    'src/row.test.ts': "import { test } from 'bun:test';\n",
    'scripts/pack.ts': 'await Bun.build({});\n',
    'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
    ...overrides,
  };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

const FILES = ['src/row.ts', 'src/index.ts', 'scripts/pack.ts', 'tsconfig.json'];
const INPUTS = {
  baseVersion: '0.3.2',
  toolchain: { bun: '1.3.5', typescript: '5.9.3' },
  peers: { zod: '4.2.1' },
};

const hashOf = (
  root: string,
  overrides: Partial<{ files: string[]; inputs: Record<string, unknown> }> = {},
) =>
  computeSdkContentHash({
    root,
    files: overrides.files ?? FILES,
    inputs: overrides.inputs ?? INPUTS,
  });

describe('computeSdkContentHash', () => {
  test('the same content gives the same key from another root, order and key order', async () => {
    const first = await sdkTree('sdk-hash-a-');
    const second = await sdkTree('sdk-hash-b-');
    const key = await hashOf(first);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(
      await hashOf(second, {
        files: [
          './tsconfig.json',
          'scripts//pack.ts',
          'src/index.ts',
          'src/row.ts',
          'src/row.ts',
        ],
        inputs: {
          peers: { zod: '4.2.1' },
          toolchain: { typescript: '5.9.3', bun: '1.3.5' },
          baseVersion: '0.3.2',
        },
      }),
    ).toBe(key);
    /* A file the product does not name — a test, a server file — is not part of the key. */
    await writeFile(path.join(first, 'src/row.test.ts'), 'changed\n');
    await writeFile(path.join(first, 'server.ts'), 'export {};\n');
    expect(await hashOf(first)).toBe(key);
  });

  test('a rename, a type-only edit, the packer and a tool version each move the key', async () => {
    const root = await sdkTree('sdk-hash-moves-');
    const key = await hashOf(root);
    const seen = new Set([key]);
    const moved = async (value: Promise<string>) => {
      const next = await value;
      expect(seen.has(next)).toBe(false);
      seen.add(next);
    };
    await moved(
      hashOf(
        await sdkTree('sdk-hash-type-', { 'src/row.ts': 'export type Row = string;\n' }),
      ),
    );
    await moved(
      hashOf(await sdkTree('sdk-hash-pack-', { 'scripts/pack.ts': 'await 1;\n' })),
    );
    await moved(
      hashOf(root, {
        inputs: { ...INPUTS, toolchain: { ...INPUTS.toolchain, bun: '1.3.6' } },
      }),
    );
    const renamed = await sdkTree('sdk-hash-rename-');
    await rename(path.join(renamed, 'src/row.ts'), path.join(renamed, 'src/rows.ts'));
    await moved(
      hashOf(renamed, {
        files: ['src/rows.ts', 'src/index.ts', 'scripts/pack.ts', 'tsconfig.json'],
      }),
    );
  });

  test('moving bytes between a name and its content does not collide', async () => {
    /* Concatenated, both trees read "ab" + "c": name and bytes are separate fields. */
    const first = await sdkTree('sdk-hash-boundary-a-', { ab: 'c' });
    const second = await sdkTree('sdk-hash-boundary-b-', { a: 'bc' });
    expect(await hashOf(first, { files: ['ab'], inputs: {} })).not.toBe(
      await hashOf(second, { files: ['a'], inputs: {} }),
    );
  });

  test('a missing file, a path out of the root and a link that leaves it are refused by name', async () => {
    const root = await sdkTree('sdk-hash-refusals-');
    const outside = await sdkTree('sdk-hash-outside-');
    await symlink(path.join(outside, 'src/row.ts'), path.join(root, 'src/escape.ts'));
    await symlink(path.join(root, 'src/row.ts'), path.join(root, 'src/inner.ts'));
    const refusal = (files: string[]) => hashOf(root, { files }).catch((error) => error);
    expect(String(await refusal(['src/absent.ts']))).toBe(
      'DevSdkRefusal: dev-sdk-source-missing: source file "src/absent.ts" is missing',
    );
    expect(String(await refusal(['../outside.ts']))).toContain(
      'dev-sdk-unsafe-path: source file "../outside.ts" does not name a file inside the root',
    );
    expect(String(await refusal(['/etc/hostname']))).toContain(
      'dev-sdk-unsafe-path: source file "/etc/hostname" is absolute',
    );
    expect(String(await refusal(['src/escape.ts']))).toContain(
      'dev-sdk-unsafe-path: source file "src/escape.ts" resolves outside the root',
    );
    expect(String(await refusal(['src']))).toContain(
      'dev-sdk-source-unreadable: source file "src" is not a regular file',
    );
    expect(String(await refusal([]))).toContain('files must name at least one file');
    /* A relative root would be read from the working directory: it is refused, so the cwd never counts. */
    expect(
      String(
        await computeSdkContentHash({ root: 'sdk', files: FILES }).catch(
          (error) => error,
        ),
      ),
    ).toContain('dev-sdk-invalid-argument: root "sdk" is not absolute');
    /* A link that stays inside the root is read through. */
    expect(await hashOf(root, { files: ['src/inner.ts'] })).toMatch(/^[0-9a-f]{64}$/);
    expect(
      String(await hashOf(root, { inputs: { at: new Date(0) } }).catch((error) => error)),
    ).toContain('dev-sdk-invalid-argument: inputs are not plain JSON');
  });

  test('an unreadable file is refused with its reason', async () => {
    const answer = await runUnprivileged(
      [
        "import { chmod, mkdir, writeFile } from 'node:fs/promises';",
        "import os from 'node:os';",
        "import path from 'node:path';",
        `import { computeSdkContentHash } from ${JSON.stringify(CONTENT_HASH_MODULE)};`,
        "const root = path.join(os.tmpdir(), 'sdk');",
        "await mkdir(path.join(root, 'src'), { recursive: true });",
        "await writeFile(path.join(root, 'src/row.ts'), 'export type Row = number;');",
        "await chmod(path.join(root, 'src/row.ts'), 0o000);",
        "const outcome = await computeSdkContentHash({ root, files: ['src/row.ts'] })",
        '  .then(() => "hashed", (error) => String(error));',
        'console.log(JSON.stringify(outcome));',
      ].join('\n'),
    );
    expect(answer).toBe(
      'DevSdkRefusal: dev-sdk-source-unreadable: source file "src/row.ts" cannot be opened (EACCES)',
    );
  });

  test('publish and status read the key: a repeat reuses, an edit is stale, a damaged tarball broken', async () => {
    const root = await sdkTree('sdk-hash-store-');
    const sdkDir = defaultDevSdkDir('example-sdk', await tempRoot('sdk-hash-home-'));
    let packCalls = 0;
    const publish = async () =>
      publishDevSdk({
        sdkDir,
        packageName: '@example/client',
        baseVersion: INPUTS.baseVersion,
        sdkContentHash: await hashOf(root),
        head: 'abc1234',
        sourceDir: root,
        pack: async ({ stageDir, devVersion }) => {
          packCalls += 1;
          const staged = path.join(stageDir, `${devVersion}.tgz`);
          await writeFile(staged, `payload-${packCalls}`);
          return { tarballPath: staged };
        },
      });
    const first = await publish();
    expect([first.reused, packCalls]).toEqual([false, 1]);
    expect((await publish()).reused).toBe(true);
    expect(packCalls).toBe(1);
    expect(
      (await inspectDevSdkStatus({ sdkDir, currentSourceHash: await hashOf(root) }))
        .state,
    ).toBe('current');

    await writeFile(path.join(root, 'src/row.ts'), 'export type Row = string;\n');
    expect(
      (await inspectDevSdkStatus({ sdkDir, currentSourceHash: await hashOf(root) }))
        .state,
    ).toBe('stale');
    const rebuilt = await publish();
    expect([rebuilt.reused, packCalls]).toEqual([false, 2]);

    await writeFile(rebuilt.manifest.tarball, 'damaged');
    expect(
      (await inspectDevSdkStatus({ sdkDir, currentSourceHash: await hashOf(root) }))
        .state,
    ).toBe('broken');
  });
});
