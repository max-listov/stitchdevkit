import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit/fs';
import { type RustProgram, releaseLicenses } from 'stitchdevkit/release/installable';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const roots = temporaryRoots();
const product = { title: 'Demo Tool (MIT)', text: 'own license' };
const REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index';

type Kind = null | 'dev' | 'build';
type Uses = readonly (readonly [name: string, ...kinds: Kind[]])[];

/**
 * A repository with a program in `window`, its libraries, and a `cargo` that answers with `<target>.json`
 * of the folder it is started in, as the real one answers `metadata --filter-platform <target>`.
 */
async function repository() {
  const base = await roots('licenses-rust-');
  const root = path.join(base, 'demo');
  const window = path.join(root, 'window');
  await mkdir(window, { recursive: true });
  const cargo = path.join(base, 'cargo');
  await writeFileExactMode(
    cargo,
    `#!/bin/sh
echo "$*" >>asked
while [ "$1" != --filter-platform ]; do shift; done
[ -f "$2.json" ] || { echo "error: the lock file needs to be updated" >&2; exit 101; }
cat "$2.json"
`,
    { mode: 0o755 },
  );
  const crates = new Map<string, object>();
  const crate = async (
    name: string,
    said: {
      license?: string | null;
      text?: string;
      from?: string | null;
      at?: string;
    } = {},
  ) => {
    const folder = said.at ?? path.join(base, 'registry', name);
    await mkdir(folder, { recursive: true });
    if (said.text !== undefined)
      await writeFile(path.join(folder, 'LICENSE-MIT'), said.text);
    crates.set(name, {
      id: name,
      name,
      version: '1.0.0',
      license: said.license === undefined ? 'MIT' : said.license,
      license_file: null,
      source: said.from === undefined ? REGISTRY : said.from,
      manifest_path: path.join(folder, 'Cargo.toml'),
    });
  };
  await crate('demo-window', { from: null, at: window });
  const answers = async (
    target: string,
    uses: Record<string, Uses>,
    start: string | null = 'demo-window',
  ) =>
    await writeFile(
      path.join(window, `${target}.json`),
      JSON.stringify({
        packages: [...crates.values()],
        resolve: {
          root: start,
          nodes: [...crates.keys()].map((id) => ({
            id,
            deps: (uses[id] ?? []).map(([pkg, ...kinds]) => ({
              pkg,
              dep_kinds: (kinds.length === 0 ? [null] : kinds).map((kind) => ({ kind })),
            })),
          })),
        },
      }),
    );
  const licenses = async (
    program: Partial<RustProgram> = {},
    rust: { texts?: Record<string, string>; cargo?: string } = {},
  ) =>
    await releaseLicenses({
      product,
      root,
      inputs: [],
      rust: {
        cargo,
        programs: [{ folder: 'window', targets: ['aarch64-apple-darwin'], ...program }],
        ...rust,
      },
    });
  return { base, root, window, crate, answers, licenses };
}

/** The titles of the list, in order. */
const titles = (text: string) =>
  text.split(`\n\n${'-'.repeat(80)}\n\n`).map((part) => part.split('\n')[0]);

test('the libraries a program is linked from, for its systems alone, without those of its build and its tests', async () => {
  const { root, window, crate, answers, licenses } = await repository();
  for (const name of [
    'shared',
    'deep',
    'mac',
    'linux',
    'windows',
    'builder',
    'tester',
    'both',
  ])
    await crate(name, { text: `${name} text` });
  await crate('own-part', { from: null, at: path.join(root, 'part') });
  const everywhere: Uses = [
    ['shared'],
    ['own-part'],
    ['builder', 'build'],
    ['tester', 'dev'],
    ['both', 'build', null],
  ];
  const below: Record<string, Uses> = {
    'own-part': [['deep']],
    builder: [['tester']],
    deep: [['shared']],
  };
  await answers('aarch64-apple-darwin', {
    ...below,
    'demo-window': [...everywhere, ['mac']],
  });
  await answers('x86_64-unknown-linux-gnu', {
    ...below,
    'demo-window': [...everywhere, ['linux']],
  });
  const common = ['both 1.0.0 (MIT)', 'deep 1.0.0 (MIT)'];
  expect(titles(await licenses())).toEqual([
    product.title,
    ...common,
    'mac 1.0.0 (MIT)',
    'shared 1.0.0 (MIT)',
  ]);
  const text = await licenses({
    targets: ['aarch64-apple-darwin', 'x86_64-unknown-linux-gnu'],
    features: ['tray', 'updates'],
    defaultFeatures: false,
  });
  expect(titles(text)).toEqual([
    product.title,
    ...common,
    'linux 1.0.0 (MIT)',
    'mac 1.0.0 (MIT)',
    'shared 1.0.0 (MIT)',
  ]);
  expect(text).toContain('deep 1.0.0 (MIT)\n\ndeep text');
  expect((await readFile(path.join(window, 'asked'), 'utf8')).split('\n').at(-2)).toBe(
    'metadata --locked --format-version 1 --filter-platform x86_64-unknown-linux-gnu --no-default-features --features tray,updates',
  );
});

test('libraries that say too little are refused together, until the product says it', async () => {
  const { base, crate, answers, licenses } = await repository();
  await crate('textless');
  await crate('silent', { license: null, text: 'silent text' });
  await crate('beside', { from: null, at: path.join(base, 'other-checkout') });
  await answers('aarch64-apple-darwin', {
    'demo-window': [['textless'], ['silent'], ['beside']],
  });
  const refused = expect(licenses()).rejects;
  for (const line of [
    'textless 1.0.0 ships no license text: add it to `rust.texts` by the name textless',
    'silent 1.0.0 does not name its license',
    path.join(base, 'registry/silent/Cargo.toml'),
    'beside 1.0.0 ships no license text',
  ])
    await refused.toThrow(line);
  const texts = { textless: 'one', silent: 'two', beside: 'three' };
  expect(titles(await licenses({}, { texts }))).toEqual([
    product.title,
    'beside 1.0.0 (MIT)',
    'silent 1.0.0',
    'textless 1.0.0 (MIT)',
  ]);
  await expect(licenses({}, { texts: { ...texts, gone: 'four' } })).rejects.toThrow(
    'needs the text given in `rust.texts` for gone',
  );
});

test('a list that cannot be made is refused, never left out', async () => {
  const { base, answers, licenses } = await repository();
  await expect(licenses()).rejects.toThrow('the lock file needs to be updated');
  await expect(licenses({}, { cargo: path.join(base, 'absent') })).rejects.toThrow(
    'Run it where the program is built',
  );
  await expect(licenses({ folder: 'gone' })).rejects.toThrow('`rust.programs` names it');
  await expect(licenses({ targets: [] })).rejects.toThrow('name its `targets`');
  await answers('aarch64-apple-darwin', {}, null);
  await expect(licenses()).rejects.toThrow('is a workspace of several packages');
});
