import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  inspectPublicationPaths,
  inspectPublicationText,
} from '../scripts/publication-privacy.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const privateHome = ['', 'home', 'personal-account', 'private'].join('/');
const safeHome = ['', 'home', 'example-user', 'project'].join('/');
const unicodeHome = privateHome.replaceAll('/', '\\u002f');
const escapedHome = privateHome.replaceAll('/', '\\/');
const uriHome = encodeURIComponent(privateHome);

test('line scanning retains late findings, HTTP context and CRLF without a line-count limit', () => {
  const padding = 'public bytes\n'.repeat(10_000);
  const contents = `${padding}https://example.invalid${privateHome}\r\n\n${privateHome}\n`;
  expect(inspectPublicationText('large.txt', contents, { scope: 'packed' })).toEqual([
    {
      file: 'large.txt',
      line: 10_003,
      rule: 'non-synthetic Linux home path',
      scope: 'packed',
    },
  ]);
  expect(inspectPublicationText('empty.txt', '\n\r\n')).toEqual([]);
  expect(inspectPublicationText('large.txt', padding)).toEqual([]);
});

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY4sAAAAASUVORK5CYII=',
  'base64',
);

async function inspect(file: string, contents: string | Uint8Array) {
  const root = await tempRoot('publication-byte-scanner-');
  await writeFile(path.join(root, file), contents);
  return inspectPublicationPaths({ root, paths: [file], scope: 'packed' });
}

function elf() {
  const bytes = Buffer.alloc(64);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  bytes.writeUInt16LE(3, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeUInt16LE(64, 52);
  return bytes;
}

function machO() {
  const bytes = Buffer.alloc(56);
  bytes.set([0xcf, 0xfa, 0xed, 0xfe]);
  bytes.writeUInt32LE(8, 12);
  bytes.writeUInt32LE(1, 16);
  bytes.writeUInt32LE(24, 20);
  bytes.writeUInt32LE(0x1b, 32);
  bytes.writeUInt32LE(24, 36);
  return bytes;
}

function elfSection(name: string, payload: Buffer, flags = 0) {
  const names = Buffer.from(`\0.shstrtab\0${name}\0`);
  const namesOffset = 64 + payload.length;
  const tableOffset = Math.ceil((namesOffset + names.length) / 8) * 8;
  const bytes = Buffer.alloc(tableOffset + 3 * 64);
  elf().copy(bytes);
  payload.copy(bytes, 64);
  names.copy(bytes, namesOffset);
  bytes.writeBigUInt64LE(BigInt(tableOffset), 40);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt16LE(3, 60);
  bytes.writeUInt16LE(1, 62);
  for (const [index, nameOffset, type, offset, size, sectionFlags] of [
    [1, 1, 3, namesOffset, names.length, 0],
    [2, 11, 1, 64, payload.length, flags],
  ] satisfies [number, number, number, number, number, number][]) {
    const section = tableOffset + index * 64;
    bytes.writeUInt32LE(nameOffset, section);
    bytes.writeUInt32LE(type, section + 4);
    bytes.writeBigUInt64LE(BigInt(sectionFlags), section + 8);
    bytes.writeBigUInt64LE(BigInt(offset), section + 24);
    bytes.writeBigUInt64LE(BigInt(size), section + 32);
    bytes.writeBigUInt64LE(1n, section + 48);
  }
  return bytes;
}

function pngChunk(type: string, payload: Buffer) {
  const contents = Buffer.concat([Buffer.from(type), payload]);
  let crc = 0xffff_ffff;
  for (const byte of contents) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb8_8320 : 0);
  }
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length);
  contents.copy(chunk, 4);
  chunk.writeUInt32BE((crc ^ 0xffff_ffff) >>> 0, chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

test('publication byte scanner covers declaration/config/license and extensionless script text', async () => {
  for (const file of [
    'index.cts',
    'index.mts',
    'README.markdown',
    'LICENSE-MIT',
    'Makefile',
    '.editorconfig',
    '.gitattributes',
  ]) {
    expect(await inspect(file, 'public text\n')).toEqual([]);
    expect(await inspect(file, privateHome)).toMatchObject([
      { rule: 'non-synthetic Linux home path', scope: 'packed' },
    ]);
  }
  for (const file of ['.eslintrc', '.nycrc'])
    expect(await inspect(file, '{"public":true}\n')).toEqual([]);
  expect(await inspect('tool', '#!/usr/bin/env node\nconsole.log("public");\n')).toEqual(
    [],
  );
  expect(await inspect('tool', `#!/usr/bin/env node\n// ${privateHome}\n`)).toMatchObject(
    [{ line: 2, rule: 'non-synthetic Linux home path', scope: 'packed' }],
  );
});

test('publication byte scanner keeps a real JSON source map and synthetic source roots public', async () => {
  const contents = JSON.stringify({
    version: 3,
    sources: ['../src/index.ts'],
    sourcesContent: ['export {};'],
    sourceRoot: safeHome,
    names: [],
    mappings: '',
  });
  expect(await inspect('index.d.ts.map', contents)).toEqual([]);
});

for (const { name, contents } of [
  {
    name: 'Unicode-escaped sources',
    contents: `{"version":3,"sources":["${unicodeHome}"]}`,
  },
  {
    name: 'slash-escaped sourceRoot',
    contents: `{"version":3,"sourceRoot":"${escapedHome}"}`,
  },
  {
    name: 'escaped sourcesContent',
    contents: `{"version":3,"sourcesContent":["first line\\n${unicodeHome}"]}`,
  },
  { name: 'nested escaped keys', contents: `{"nested":{"${unicodeHome}":"public"}}` },
  {
    name: 'URI-encoded sources',
    contents: JSON.stringify({ version: 3, sources: [uriHome] }),
  },
  {
    name: 'URI-encoded sourceRoot',
    contents: JSON.stringify({ version: 3, sourceRoot: uriHome }),
  },
  {
    name: 'URI-encoded sourcesContent',
    contents: JSON.stringify({ version: 3, sourcesContent: [uriHome] }),
  },
])
  test(`publication byte scanner sees ${name} after JSON/URI decoding`, async () => {
    expect(inspectPublicationText('index.js.map', contents)).toEqual([]);
    expect(await inspect('index.js.map', contents)).toMatchObject([
      { line: 1, rule: 'non-synthetic Linux home path', scope: 'packed' },
    ]);
  });

test('publication byte scanner decodes ordinary JSON and rejects malformed maps', async () => {
  expect(
    await inspect('package.json', `{"nested":{"path":"${unicodeHome}"}}`),
  ).toMatchObject([{ rule: 'non-synthetic Linux home path', scope: 'packed' }]);
  await expect(inspect('index.js.map', '{"version":3,"sources":[')).rejects.toThrow(
    'Publication JSON is malformed',
  );
});

test('JSONC comments and trailing commas keep all decoded keys, duplicate values and lines visible', async () => {
  for (const file of [
    'config.jsonc',
    '.eslintrc',
    '.nycrc',
    '.eslintrc.json',
    '.nycrc.json',
    'tsconfig.json',
    'tsconfig.build.json',
    'jsconfig.json',
  ]) {
    expect(
      await inspect(file, '{\n// unmatched " in a comment\n"public": [true,],\n}\n'),
    ).toEqual([]);
    const contents = `{\n// public\n"duplicate": "${unicodeHome}",\n"duplicate": "public",\n"nested": {"${uriHome}": "public",},\n}`;
    expect(inspectPublicationText(file, contents)).toEqual([]);
    expect(await inspect(file, contents)).toMatchObject([
      { line: 3, rule: 'non-synthetic Linux home path', scope: 'packed' },
      { line: 5, rule: 'non-synthetic Linux home path', scope: 'packed' },
    ]);
    expect(await inspect(file, `// ${privateHome}\n{"public":true,}`)).toMatchObject([
      { line: 1, rule: 'non-synthetic Linux home path', scope: 'packed' },
    ]);
    for (const invalid of [
      '',
      '{,}',
      '[,]',
      '[1,,]',
      '1/* comment */2',
      '{"a":tr/* comment */ue}',
      '{"a":1,/* unfinished',
      "{'a': 1}",
    ])
      await expect(inspect(file, invalid)).rejects.toThrow(
        'Publication JSONC is malformed',
      );
  }
  for (const file of ['package.json', 'index.js.map'])
    for (const invalid of ['{"public":true,}', '{/* comment */"public":true}'])
      await expect(inspect(file, invalid)).rejects.toThrow(
        'Publication JSON is malformed',
      );
});

test('publication byte scanner refuses unknown opaque and binary bytes disguised as text', async () => {
  await expect(inspect('opaque.bin', Buffer.from([0, 1, 2]))).rejects.toThrow(
    'no declared scanner',
  );
  await expect(inspect('renamed.js', Buffer.from([0, 1, 2]))).rejects.toThrow(
    'no declared scanner',
  );
  await expect(inspect('renamed.js', Buffer.from([1, 2]))).rejects.toThrow(
    'binary control bytes',
  );
  await expect(inspect('renamed.js', Buffer.from([0xff]))).rejects.toThrow(
    'not valid UTF-8',
  );
});

test('DEL in valid UTF-8 text stays scannable without hiding private text or permitting C0 bytes', async () => {
  const del = String.fromCharCode(127);
  for (const file of ['index.js', 'index.mjs', 'LICENSE']) {
    expect(await inspect(file, `const chars = "ab${del}cd";\n`)).toEqual([]);
    expect(
      await inspect(file, `const chars = "ab${del}cd";\n// ${del}${privateHome}${del}\n`),
    ).toMatchObject([
      { line: 2, rule: 'non-synthetic Linux home path', scope: 'packed' },
    ]);
    /* NUL makes the file binary, which a packed surface refuses; other C0 bytes refuse as text. */
    await expect(inspect(file, 'const chars = "ab\0cd";\n')).rejects.toThrow(
      'no declared scanner',
    );
    for (const byte of [1, 27, 31])
      await expect(
        inspect(file, `const chars = "ab${String.fromCharCode(byte)}cd";\n`),
      ).rejects.toThrow('binary control bytes');
  }
  /* Text by its bytes, not its name: a DEL-only file is read like any other text. */
  expect(await inspect('opaque.bin', del)).toEqual([]);
  expect(await inspect('opaque.bin', `${del}${privateHome}`)).toMatchObject([
    { rule: 'non-synthetic Linux home path', scope: 'packed' },
  ]);
});

test('publication byte scanner reads magic-validated native executables and raw private strings', async () => {
  for (const bytes of [elf(), machO()]) {
    expect(await inspect('native-executable', bytes)).toEqual([]);
    expect(
      await inspect('native.node', Buffer.concat([bytes, Buffer.from(privateHome)])),
    ).toMatchObject([{ rule: 'non-synthetic Linux home path', scope: 'packed' }]);
  }
  await expect(
    inspect('fake.node', Buffer.from([0x7f, 0x45, 0x4c, 0x46])),
  ).rejects.toThrow('Malformed ELF');
  await expect(
    inspect('fake.node', Buffer.from([0xcf, 0xfa, 0xed, 0xfe])),
  ).rejects.toThrow('Malformed Mach-O');
  await expect(
    inspect(
      'fake.node',
      Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60)]),
    ),
  ).rejects.toThrow('Malformed ELF');
});

test('publication byte scanner keeps either byte alignment of UTF-16 native strings visible', async () => {
  for (const contents of [
    Buffer.from(privateHome, 'utf16le'),
    Buffer.from(privateHome, 'utf16le').swap16(),
  ])
    for (const prefix of [Buffer.alloc(0), Buffer.from([0])])
      expect(
        await inspect('native.node', Buffer.concat([elf(), prefix, contents])),
      ).toMatchObject([{ rule: 'non-synthetic Linux home path', scope: 'packed' }]);
});

test('native home paths adjacent to alphabetic symbols remain visible in ASCII and UTF-16', async () => {
  const mac = ['', 'Users', 'personal-account', 'private'].join('/');
  for (const [home, rule] of [
    [privateHome, 'non-synthetic Linux home path'],
    [mac, 'non-synthetic macOS home path'],
  ]) {
    const contents = `Deadlock${home}`;
    for (const bytes of [
      Buffer.from(contents),
      Buffer.from(contents, 'utf16le'),
      Buffer.from(contents, 'utf16le').swap16(),
    ])
      expect(await inspect('native.node', Buffer.concat([elf(), bytes]))).toMatchObject([
        { rule, scope: 'packed' },
      ]);
  }
  // Native strings do not gain an HTTP text exception.
  expect(
    await inspect(
      'native.node',
      Buffer.concat([elf(), Buffer.from(`https://example.invalid${privateHome}`)]),
    ),
  ).toMatchObject([{ rule: 'non-synthetic Linux home path', scope: 'packed' }]);
});

test('publication byte scanner refuses compressed ELF metadata and malformed section bounds', async () => {
  expect(
    await inspect('native.node', elfSection('.rodata', Buffer.from('public'))),
  ).toEqual([]);
  const compressedHeader = Buffer.alloc(24);
  compressedHeader.writeUInt32LE(1);
  compressedHeader.writeBigUInt64LE(BigInt(Buffer.byteLength(privateHome)), 8);
  compressedHeader.writeBigUInt64LE(1n, 16);
  const compressed = elfSection(
    '.debug_str',
    Buffer.concat([compressedHeader, deflateSync(Buffer.from(privateHome))]),
    0x800,
  );
  expect(inspectPublicationText('native.node', compressed.toString('latin1'))).toEqual(
    [],
  );
  await expect(inspect('native.node', compressed)).rejects.toThrow('compressed ELF');
  for (const name of ['.zdebug_str', '.gnu_debugdata'])
    await expect(
      inspect('native.node', elfSection(name, Buffer.from('encoded metadata'))),
    ).rejects.toThrow('compressed ELF');
  await expect(inspect('native.node', compressed.subarray(0, -1))).rejects.toThrow(
    'ELF section table',
  );
});

test('publication byte scanner covers actual Wasm and PNG formats without treating them as text', async () => {
  const wasm = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  for (const [name, bytes] of [
    ['asset.wasm', wasm],
    ['asset.png', png],
  ] satisfies [string, Buffer][]) {
    expect(await inspect(name, bytes)).toEqual([]);
    expect(
      await inspect(name, Buffer.concat([bytes, Buffer.from(privateHome)])),
    ).toMatchObject([{ rule: 'non-synthetic Linux home path', scope: 'packed' }]);
  }
  await expect(inspect('fake.wasm', wasm.subarray(0, 4))).rejects.toThrow(
    'Malformed Wasm',
  );
  await expect(inspect('fake.png', png.subarray(0, 4))).rejects.toThrow('Malformed PNG');
});

test('publication byte scanner refuses encoded PNG text metadata and truncated chunks', async () => {
  const encoded = deflateSync(Buffer.from(privateHome));
  for (const [type, prefix] of [
    ['zTXt', Buffer.from('Comment\0\0')],
    ['iTXt', Buffer.concat([Buffer.from('Comment'), Buffer.from([0, 1, 0, 0, 0])])],
    ['iCCP', Buffer.from('Profile\0\0')],
  ] satisfies [string, Buffer][]) {
    const bytes = pngChunk(type, Buffer.concat([prefix, encoded]));
    expect(inspectPublicationText('asset.png', bytes.toString('latin1'))).toEqual([]);
    await expect(inspect('asset.png', bytes)).rejects.toThrow('PNG publication metadata');
  }
  await expect(
    inspect('asset.png', pngChunk('tEXt', Buffer.from('Comment\0public'))),
  ).rejects.toThrow('PNG publication metadata');
  await expect(inspect('asset.png', png.subarray(0, -12))).rejects.toThrow(
    'Malformed PNG',
  );
  const malformed = Buffer.from(png);
  malformed.writeUInt32BE(0xffff_ffff, 33);
  await expect(inspect('asset.png', malformed)).rejects.toThrow('Malformed PNG');
});

test('publication byte scanner reads armored signatures and their encoded binary strings', async () => {
  const armor = (contents: Uint8Array, version = 'public') =>
    `-----BEGIN PGP SIGNATURE-----\nVersion: ${version}\n\n${Buffer.from(contents).toString('base64')}\n-----END PGP SIGNATURE-----\n`;
  expect(await inspect('native.sig', armor(Buffer.from([0x88, 0x00])))).toEqual([]);
  expect(
    await inspect('native.sig', armor(Buffer.from([0x88, 0x00]), privateHome)),
  ).toMatchObject([{ rule: 'non-synthetic Linux home path', scope: 'packed' }]);
  expect(await inspect('native.sig', armor(Buffer.from(privateHome)))).toMatchObject([
    { rule: 'non-synthetic Linux home path', scope: 'packed' },
  ]);
  await expect(
    inspect('native.sig', '-----BEGIN PGP SIGNATURE-----\ninvalid'),
  ).rejects.toThrow('Malformed armored publication signature');
});

test('armored checksum metadata is bounded and terminal rather than an ignored payload', async () => {
  const body = Buffer.from('public').toString('base64');
  const armor = (lines: string) =>
    `-----BEGIN PGP SIGNATURE-----\n\n${lines}\n-----END PGP SIGNATURE-----\n`;
  expect(await inspect('native.sig', armor(`${body}\n=YWJj`))).toEqual([]);
  const encodedPrivate = Buffer.from(privateHome).toString('base64');
  for (const lines of [
    `${body}\n=${encodedPrivate}`,
    `${body}\n=YWJj\n=YWJj`,
    `${body}\n=YWJj\n${body}`,
    `${body}\n=`,
    `${body}\n=Y`,
    `${body}\n=YWJjZ`,
  ])
    await expect(inspect('native.sig', armor(lines))).rejects.toThrow(
      'Malformed armored publication signature',
    );
  expect(await inspect('native.sig', armor(`${encodedPrivate}\n=YWJj`))).toMatchObject([
    { rule: 'non-synthetic Linux home path', scope: 'packed' },
  ]);
});
