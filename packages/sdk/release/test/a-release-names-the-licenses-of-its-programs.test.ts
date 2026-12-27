import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  InstallableReleaseError,
  releaseLicenses,
} from 'stitchdevkit/release/installable';
import { buildBunProgram } from 'stitchkit/service-host';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const roots = temporaryRoots();
const product = { title: 'Demo Tool (MIT)', text: 'own license\n' };

/** A repository with a package of its own and the installed ones. */
async function repository() {
  const root = path.join(await roots('licenses-'), 'demo');
  const install = async (folder: string, name: string, files: Record<string, string>) => {
    const target = path.join(root, folder);
    await mkdir(target, { recursive: true });
    const manifest = JSON.stringify({ name, version: '1.0.0', license: 'MIT' });
    for (const [file, text] of Object.entries({
      'package.json': manifest,
      'index.js': '',
      ...files,
    }))
      await writeFile(path.join(target, file), text);
    return `${folder}/index.js`;
  };
  return { root, install };
}

test('every package once, with all its texts, between the product and Bun', async () => {
  const { root, install } = await repository();
  const inputs = [
    await install('node_modules/zeta', 'zeta', {
      LICENSE: 'zeta text',
      NOTICE: 'zeta notice',
    }),
    await install('node_modules/zeta', 'zeta', {}),
    await install('node_modules/.store/a/node_modules/@demo/alpha', '@demo/alpha', {
      'license.md': 'alpha text',
    }),
    await install('node_modules/.store/b/node_modules/@demo/alpha', '@demo/alpha', {
      'license.md': 'alpha text',
    }),
    await install('packages/own', '@demo/own', {}),
    'node_modules/@demo/own/index.js',
  ];
  await mkdir(path.join(root, 'node_modules/@demo'), { recursive: true });
  await symlink(
    path.join(root, 'packages/own'),
    path.join(root, 'node_modules/@demo/own'),
  );
  const line = `\n\n${'-'.repeat(80)}\n\n`;
  expect(
    await releaseLicenses({
      product,
      root,
      inputs,
      others: [{ title: 'Drawings: https://example.com', text: 'drawings text' }],
      bun: { version: '1.5.0', text: 'bun text' },
    }),
  ).toBe(
    `${[
      'Demo Tool (MIT)\n\nown license',
      '@demo/alpha 1.0.0 (MIT)\n\nalpha text',
      'zeta 1.0.0 (MIT)\n\nzeta text\nzeta notice',
      'Drawings: https://example.com\n\ndrawings text',
      'Bun 1.5.0: https://github.com/oven-sh/bun/tree/bun-v1.5.0\n\nbun text',
    ].join(line)}\n`,
  );
});

test('a program names its own files, and the licenses come from them', async () => {
  const { root, install } = await repository();
  await install('node_modules/zeta', 'zeta', {
    'index.js': 'export const zeta = 1;',
    LICENSE: 'zeta text',
  });
  await install('node_modules/unused', 'unused', { LICENSE: 'unused text' });
  const drawings = await install('node_modules/drawings', 'drawings', {
    LICENSE: 'drawings text',
  });
  const entry = path.join(root, 'main.ts');
  await writeFile(entry, "import { zeta } from 'zeta';\nconsole.log(zeta);\n");
  const { inputs } = await buildBunProgram({
    entry,
    outputPath: path.join(root, 'dist/demo-tool'),
    files: { 'drawings.js': path.join(root, drawings) },
  });
  const text = await releaseLicenses({ product, root, inputs });
  expect(text).toContain('zeta 1.0.0 (MIT)\n\nzeta text');
  expect(text).toContain('drawings 1.0.0 (MIT)\n\ndrawings text');
  expect(text).not.toContain('unused');
});

test('a package of a workspace gives the folder its build ran in, and is told so when it does not', async () => {
  const { root, install } = await repository();
  await install('packages/app', '@demo/app', {});
  await install('node_modules/zeta', 'zeta', { LICENSE: 'zeta text' });
  const inputs = ['index.js', '../../node_modules/zeta/index.js'];
  const buildFolder = path.join(root, 'packages/app');
  expect(await releaseLicenses({ product, root, inputs, buildFolder })).toContain(
    'zeta 1.0.0 (MIT)\n\nzeta text',
  );
  await expect(releaseLicenses({ product, root, inputs })).rejects.toMatchObject({
    code: 'installable-release-license-missing',
    message: expect.stringContaining('the folder the build ran in as `buildFolder`'),
  });
  /* The folder is right when the others are there: this one the build wrote and took away again. */
  const written = releaseLicenses({
    product,
    root,
    inputs: [...inputs, 'written.js'],
    buildFolder,
  });
  await expect(written).rejects.toMatchObject({
    message: expect.stringContaining('If the build wrote this file itself, leave it out'),
  });
});

test('a package without a text is refused until the product gives one, and a text nobody needs too', async () => {
  const { root, install } = await repository();
  const bare = await install('node_modules/bare', 'bare', {});
  const full = await install('node_modules/full', 'full', { LICENSE: 'full text' });
  const code = 'installable-release-license-missing';
  await expect(releaseLicenses({ product, root, inputs: [bare] })).rejects.toMatchObject({
    code,
    message: 'bare 1.0.0 ships no license text: add it to `texts` by the name bare',
  });
  const poor = await install('node_modules/poor', 'poor', {});
  await expect(
    releaseLicenses({ product, root, inputs: [bare, full, poor] }),
  ).rejects.toThrow(
    /^bare 1\.0\.0 ships no license text.*\npoor 1\.0\.0 ships no license text[^\n]*$/,
  );
  const texts = { bare: 'bare text' };
  expect(await releaseLicenses({ product, root, inputs: [bare], texts })).toContain(
    'bare 1.0.0 (MIT)\n\nbare text',
  );
  await expect(
    releaseLicenses({ product, root, inputs: [full], texts }),
  ).rejects.toMatchObject({
    code,
    message: 'no package of the release needs the text given in `texts` for bare',
  });
  await expect(
    releaseLicenses({ product, root, inputs: [], bun: { version: '1.5.0', text: ' ' } }),
  ).rejects.toMatchObject({ code });
});

test('a package that does not name its license is refused with the file to look at, until the product says it', async () => {
  const { root, install } = await repository();
  const refused = async (name: string, manifest: object, message: string) => {
    const input = await install(`node_modules/${name}`, name, {
      'package.json': JSON.stringify(manifest),
      LICENSE: 'shipped text',
    });
    const refusal = expect(releaseLicenses({ product, root, inputs: [input] })).rejects;
    await refusal.toBeInstanceOf(InstallableReleaseError);
    await refusal.toThrow(message);
    await refusal.toThrow(`node_modules/${name}/package.json`);
    return input;
  };
  const what = '2.0.0 does not name its license';
  await refused(
    'blank',
    { name: 'blank', version: '2.0.0', license: ' ' },
    `blank ${what}`,
  );
  await refused('unnamed', { license: 'MIT' }, 'names no package: it needs `name`');
  const silent = { name: 'silent', version: '2.0.0' };
  const inputs = [await refused('silent', silent, `silent ${what}`)];
  const texts = { silent: 'MIT, by its author' };
  expect(await releaseLicenses({ product, root, inputs, texts })).toContain(
    'silent 2.0.0\n\nMIT, by its author\nshipped text',
  );
});

test('a file the build wrote for the program is refused with what to do, whether it is still there or gone', async () => {
  const { root } = await repository();
  await mkdir(root, { recursive: true });
  const work = await roots('licenses-build-');
  const there = path.join(work, 'install.sh');
  await writeFile(there, '');
  for (const input of [there, path.join(work, 'gone.tgz')]) {
    const refusal = expect(releaseLicenses({ product, root, inputs: [input] })).rejects;
    await refusal.toThrow('leave it out of `inputs` and add a file of every package');
    await refusal.not.toThrow('buildFolder');
  }
});

test('a file from another checkout is refused, not taken for the own code', async () => {
  const { root } = await repository();
  await mkdir(root, { recursive: true });
  const other = path.join(await roots('licenses-other-'), 'index.js');
  await writeFile(other, '');
  await expect(releaseLicenses({ product, root, inputs: [other] })).rejects.toThrow(
    'nothing says whose license it has',
  );
});

test('an archive the program carries does not hide the packages in it', async () => {
  const { root, install } = await repository();
  const zeta = await install('node_modules/zeta', 'zeta', { LICENSE: 'zeta text' });
  await install('node_modules/@demo/alpha', '@demo/alpha', { LICENSE: 'alpha text' });
  const own = await install('packages/own', '@demo/own', {});
  const manifest = (name: string) => JSON.stringify({ name, version: '1.0.0' });
  const archive = path.join(root, 'resources.tgz');
  await Bun.write(
    archive,
    new Bun.Archive(
      {
        './node_modules/@demo/alpha/package.json': manifest('@demo/alpha'),
        './node_modules/@demo/alpha/dist/package.json': '{"type":"module"}',
        './node_modules/@demo/own/package.json': manifest('@demo/own'),
        './node_modules/zeta/package.json': manifest('zeta'),
        './package.json': manifest('resources'),
      },
      { compress: 'gzip' },
    ),
  );
  const licenses = (...inputs: string[]) =>
    releaseLicenses({ product, root, inputs: ['resources.tgz', ...inputs] });
  await expect(licenses(zeta)).rejects.toThrow(
    `${archive} holds @demo/alpha 1.0.0, @demo/own 1.0.0, and \`inputs\` names no file of it`,
  );
  const listed = await licenses(
    zeta,
    'node_modules/@demo/alpha/package.json',
    path.join(path.dirname(own), 'package.json'),
  );
  expect(listed).toContain('zeta text');
  expect(listed).toContain('alpha text');
});

test('a tar.gz archive holding two native executables is accepted without npm packages and still refuses unlisted packages', async () => {
  const { root, install } = await repository();
  const zeta = await install('node_modules/zeta', 'zeta', { LICENSE: 'zeta text' });
  const guardSource = path.join(root, 'native/demo-tool-guard.c');
  await mkdir(path.dirname(guardSource), { recursive: true });
  await writeFile(guardSource, 'int main(void) { return 0; }\n');
  const dualArchive = path.join(root, 'demo-tool-linux-x64.tar.gz');
  const macho = Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
  await Bun.write(
    dualArchive,
    new Bun.Archive(
      {
        './bin/demo-tool': macho,
        './bin/demo-tool-guard': macho,
      },
      { compress: 'gzip' },
    ),
  );
  const text = await releaseLicenses({
    product,
    root,
    inputs: [zeta, guardSource, dualArchive],
    others: [{ title: 'Guard Helper (ISC)', text: 'guard helper license' }],
  });
  expect(text).toContain('zeta 1.0.0 (MIT)\n\nzeta text');
  expect(text).toContain('Guard Helper (ISC)\n\nguard helper license');

  // Negative control: an unlisted npm package hidden beside the two native binaries is still refused.
  const taintedArchive = path.join(root, 'demo-tool-tainted.tar.gz');
  await Bun.write(
    taintedArchive,
    new Bun.Archive(
      {
        './bin/demo-tool': macho,
        './bin/demo-tool-guard': macho,
        './node_modules/hidden/package.json': JSON.stringify({
          name: 'hidden',
          version: '2.0.0',
        }),
      },
      { compress: 'gzip' },
    ),
  );
  await expect(
    releaseLicenses({ product, root, inputs: [zeta, taintedArchive] }),
  ).rejects.toThrow(/hidden 2\.0\.0/);
});
