import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const tempRoot = temporaryRoots();
const BINARIES = path.resolve(devkitPackageRoot, '../..', 'node_modules/.bin');

/** A project on the strict profile alone, without the plugins. */
async function project(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-strict-');
  const all: Record<string, string> = {
    'biome.json': JSON.stringify({
      root: true,
      extends: [path.join(devkitPackageRoot, 'quality/configs/biome.json')],
    }),
    ...files,
  };
  for (const [name, content] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

const biome = (root: string, ...args: string[]) =>
  runProcess([path.join(BINARIES, 'biome'), ...args], root);

test('an automatic fix keeps the exact type of a literal, and the annotation a mutable value repeats is still named', async () => {
  const root = await project({
    'package.json': '{"name":"sample"}\n',
    'src/index.ts': `export const accepted: true = true;
export const read: 'read' = 'read';
export const answer: { accepted: true; kind: 'read' } = (() => {
  const inner: true = true;
  const kind: 'read' = 'read';
  const result = { inner, kind };
  return { accepted: result.inner, kind: result.kind };
})();
`,
    'src/count.ts':
      'let count: number = 1;\nexport function next(): number {\n  count += 1;\n  return count;\n}\n',
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, types: [] },
      include: ['src'],
    }),
  });
  const typechecks = async () =>
    (await runProcess([path.join(BINARIES, 'tsc'), '-p', root], root)).stdout;
  expect(await typechecks()).toBe('');
  await biome(root, 'check', '--write');
  expect(await typechecks()).toBe('');
  const written = await readFile(path.join(root, 'src/index.ts'), 'utf8');
  expect(written).toContain("read = 'read' as const");
  expect(written).toContain('accepted: true = true');

  const named = await biome(root, 'lint', 'src/count.ts');
  expect(named.stderr).toContain('noInferrableTypes');
  await biome(root, 'check', '--write', '--unsafe', 'src/count.ts');
  expect(await readFile(path.join(root, 'src/count.ts'), 'utf8')).toStartWith(
    'let count = 1;\n',
  );
});

test('a hook is looked for where the package depends on React, and nowhere else', async () => {
  const method = `class Executor {
  usePolicy(next: string): string {
    return next;
  }
}
export function apply(executor: Executor, next: string | null): string | null {
  if (next === null) return null;
  return executor.usePolicy(next);
}
`;
  const hook = (result: string) => `import { useState } from 'react';
export function View({ start }: { start: string | null }) {
  if (start === null) return null;
  const [value] = useState(start);
  return ${result};
}
`;
  const root = await project({
    'package.json': '{"name":"root","workspaces":["packages/*"]}\n',
    'packages/server/package.json': '{"name":"server"}\n',
    'packages/server/src/apply.ts': method,
    'packages/web/package.json': '{"name":"web","dependencies":{"react":"19.0.0"}}\n',
    'packages/web/src/view.tsx': hook('<p>{value}</p>'),
    'packages/web/src/value.ts': hook('value'),
  });
  const { stderr } = await biome(root, 'lint', '--max-diagnostics=none');
  const named = [...stderr.matchAll(/^(\S+?):\d+:\d+ lint\/correctness\/useHook/gm)].map(
    ([, file]) => file,
  );
  expect(named.sort()).toEqual([
    'packages/web/src/value.ts',
    'packages/web/src/view.tsx',
  ]);
});

test('visible text, a scrollable region reached by the keyboard and a shell command are correct code', async () => {
  const root = await project({
    'package.json': '{"name":"web","dependencies":{"react":"19.0.0"}}\n',
    'src/table.tsx': `export const thirdLine = (card: HTMLElement) => card.innerText.split('\\n')[2];
export function Table() {
  return (
    <div role='region' aria-label='Prices' tabIndex={0}>
      <table />
    </div>
  );
}
`,
    'src/shell.ts': "export const shell = '${SHELL:-/bin/bash} -l';\n",
    'src/image.tsx': "export const Photo = () => <img src='/a.png' />;\n",
  });
  const read = await biome(
    root,
    'lint',
    '--error-on-warnings',
    'src/table.tsx',
    'src/shell.ts',
  );
  expect(read.stderr + read.stdout).not.toContain('lint/');
  expect(read.exitCode).toBe(0);
  /* The other accessibility rules still judge. */
  expect((await biome(root, 'lint', 'src/image.tsx')).stderr).toContain('useAltText');
});
