import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DevkitCliOutputSchemas } from 'stitchdevkit/cli';
import {
  DOCUMENT_ASSETS_DIR,
  DOCUMENT_MEDIA_EXTENSIONS,
  DocumentMediaQuerySchema,
  documentAssetsDirOf,
  documentDocsRoot,
  documentMediaMentions,
  documentMediaMoments,
  documentMediaOf,
  documentMediaRoots,
  documentMediaState,
  documentRelativePath,
  documentSlugOf,
  mediaBytesMatch,
  resolveDocumentMedia,
  sniffMediaBytes,
} from 'stitchdevkit/document-media';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../../release/src/devkit-cli.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();

const PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
]);
const PNG_BYTES_ALT = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 83,
]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

/** The first 36 bytes of files ffmpeg wrote: a tone of a third of a second, and a video. */
const SOUNDS = {
  taggedMp3: Uint8Array.fromHex(
    '49443304000000000022545353450000000e0000034c61766636322e332e313030000000',
  ),
  bareMp3: Uint8Array.fromHex(
    'fffb50c40000074c0165b4308031bd9a259b3b000000005392cbbed6dc0f9f1002070b83',
  ),
  m4a: Uint8Array.fromHex(
    '0000001c667479704d344120000002004d34412069736f6d69736f320000000866726565',
  ),
  aac: Uint8Array.fromHex(
    'fff15040213ffcde02004c61766336322e31312e313030000260ac5ba9507226a578f5e3',
  ),
  wav: Uint8Array.fromHex(
    '52494646a267000057415645666d7420100000000100010044ac00008858010002001000',
  ),
  flac: Uint8Array.fromHex(
    '664c614300000022120012000004430004e30ac440f0000033ae9eee3d7b33a65acb007e',
  ),
  ogg: Uint8Array.fromHex(
    '4f67675300020000000000000000089859c90000000015513476011e01766f7262697300',
  ),
  opus: Uint8Array.fromHex(
    '4f67675300020000000000000000618013d200000000beb050a101134f70757348656164',
  ),
  mp4: Uint8Array.fromHex(
    '000000206674797069736f6d0000020069736f6d69736f32617663316d70343100000008',
  ),
};

/** A film of eight black seconds whose sound ends in the first one, packed; its frames are zeroed. */
const SHORT_SOUND_FILM = Bun.gunzipSync(
  Uint8Array.fromBase64(
    'H4sIAAAAAAACA+1YzWsTQRR/s5vUIEGCTalIoFEq9CLYEntRIWDBHLwViwctbDKbD7qbXXYmQYvIghf/Ai8i9A8QryKC9ODNswfxVERQPOqhF41vZmebyaYt9eZhHvv2vZn3NfPmN4ENAFTb/GHYY4EPYIGQyCvOsLXsh7VlACi0I9cFKL7xqcPBkCFDhgwZMmTIkCFDhv5fyn/3g2CIiucPu3TSZn8DWKgDAfGMiWRSZMb14wva+CH1mUfOFur3+JasaU9nW5hOc5K6JcUAiy7lDGXF9RgfR4i8sYq11n3ac1Cp+jS797r43oM77+Xgcpd6UWoZ9qire27gOGg4feq5wof88Xv9NirloS+T6stcpImtQiO3rW2jOIi8aqKTd4w3PdRRMqr5vBJfnUe0Qmy6BA2UjdSjeBv9q16v+WBltXbYQZwbjfBdQ6+bhMLp0R7Md1C+/LS5uyaOJCdeheuNZ3cJzHR/fPlwcff3/r6sFTosVKsQXG7ySLXYnk2zMy7bn662oA6ojLvS5wU3WmPfU8lcnNhJHSbGB3FqPpmx1LiGuVtjmEmrlZFE2fJKFzHbWldwndZrcSIZPot8RukVxluBVucKpruGphcYe/8YaFtq+b90EJN/v1JHQFvkzalY8vFoaIsrMLtzGLRZMOjrnus4phq0YwXtEvMnkp4E1msK1o8zsO7jHynO1LZJcovVr8Cqy6gEiB3H8SXsYw7lfH1OGt8iNraf5HEmP/d04yvMoEasSVgmPqIdGiyFT04+srK9g3JJg5AOGTL2l/pSBjYIJwuvnrWJ5kfIz5H3kmtwABWMt36i6y3Uz7NOSEWiKPC8tJa8kBXW7IjLlVqIBtYbA8pFr676Lk97dkE/QDz0yAlDTz/EQs9j/C9fxN1RyhIAAA==',
  ),
);

/** Silence of a given length: one byte a sample, a hundred samples a second. */
function silence(seconds: number): Uint8Array {
  const samples = seconds * 100;
  const bytes = new Uint8Array(44 + samples).fill(128, 44);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  view.setUint32(4, 36 + samples, true);
  bytes.set(new TextEncoder().encode('WAVEfmt '), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 100, true);
  view.setUint32(28, 100, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  bytes.set(new TextEncoder().encode('data'), 36);
  view.setUint32(40, samples, true);
  return bytes;
}

async function seedRepo(files: Record<string, string | Uint8Array>): Promise<string> {
  const root = await tempRoot('document-media-');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/docs-app' },
      rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
    }),
  );
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    await mkdir(path.dirname(absolute), { recursive: true });
    if (typeof content === 'string') {
      await writeFile(absolute, content, 'utf8');
    } else {
      await writeFile(absolute, content);
    }
  }
  return root;
}

async function runDoc(cwd: string, args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runDevkitCli({
    args: ['doc', ...args],
    cwd,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

describe('stitchdevkit/document-media browser-safe contract', () => {
  test('computes roots, asset folders, relative links, formats, and comparison states', () => {
    expect(DOCUMENT_ASSETS_DIR).toBe('assets');
    expect(DOCUMENT_MEDIA_EXTENSIONS).toEqual([
      'png',
      'jpg',
      'jpeg',
      'webp',
      'avif',
      'gif',
      'mp4',
      'webm',
      'mp3',
      'm4a',
      'aac',
      'wav',
      'flac',
      'ogg',
      'opus',
    ]);

    expect(documentMediaOf('hero.webp')?.kind).toBe('image');
    expect(documentMediaOf('walkthrough.MP4')?.kind).toBe('video');
    expect(documentMediaOf('take.mp3')).toEqual({
      ext: 'mp3',
      kind: 'audio',
      type: 'audio/mpeg',
      max: 25 * 1024 * 1024,
    });
    expect(documentMediaOf('icon.svg')).toBeNull();
    expect(documentMediaOf('notes.txt')).toBeNull();

    expect(documentDocsRoot('docs/backlog/in-progress/2026-12-27-card.md')).toBe('docs');
    expect(documentDocsRoot('data/docs/architecture/media.md')).toBe('data/docs');
    expect(documentDocsRoot('backlog/inbox/task.md')).toBe('');
    expect(documentDocsRoot('README.md')).toBeNull();

    expect(documentMediaRoots('docs/backlog/done/task.md')).toEqual(['docs']);
    expect(documentMediaRoots('README.md')).toEqual(['docs', 'assets']);

    expect(documentSlugOf('docs/backlog/done/2026-12-27-card.md')).toBe(
      '2026-12-27-card',
    );
    expect(documentAssetsDirOf('docs/backlog/done/2026-12-27-card.md')).toBe(
      'docs/assets/2026-12-27-card',
    );
    expect(documentAssetsDirOf('README.md')).toBeNull();

    expect(
      documentRelativePath(
        'docs/backlog/done/2026-12-27-card.md',
        'docs/assets/2026-12-27-card/shot.png',
      ),
    ).toBe('../../assets/2026-12-27-card/shot.png');

    expect(documentMediaState('before')).toBe('before');
    expect(documentMediaState('AFTER')).toBe('after');
    expect(documentMediaState(' \u0414\u043e ')).toBe('before');
    expect(documentMediaState('\u043f\u043e\u0441\u043b\u0435')).toBe('after');
    expect(documentMediaState('screenshot')).toBeNull();
    expect(documentMediaState(undefined)).toBeNull();

    expect(mediaBytesMatch('png', PNG_BYTES)).toBe(true);
    expect(sniffMediaBytes(WEBP_BYTES)).toBe('webp');
    expect(
      DocumentMediaQuerySchema.parse({
        repoKey: 'example/app',
        doc: 'docs/guide.md',
        src: 'assets/guide/shot.png',
      }),
    ).toEqual({
      repoKey: 'example/app',
      workspace: '',
      doc: 'docs/guide.md',
      src: 'assets/guide/shot.png',
    });
  });

  test('resolves lawful paths and enforces unified SVG refusal, traversal, scheme, and naming rules', () => {
    expect(
      resolveDocumentMedia(
        'docs/backlog/done/2026-12-27-card.md',
        '../../assets/2026-12-27-card/shot.png',
      ),
    ).toEqual({
      state: 'repository',
      path: 'docs/assets/2026-12-27-card/shot.png',
      kind: 'image',
    });

    expect(resolveDocumentMedia('README.md', './docs/brand/hero.webp')).toEqual({
      state: 'repository',
      path: 'docs/brand/hero.webp',
      kind: 'image',
    });

    expect(resolveDocumentMedia('docs/guide.md', 'https://example.com/demo.mp4')).toEqual(
      {
        state: 'public',
        url: 'https://example.com/demo.mp4',
        kind: 'video',
      },
    );

    expect(
      resolveDocumentMedia(
        'docs/guide.md',
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
      ),
    ).toEqual({
      state: 'public',
      url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
      kind: 'image',
    });

    expect(
      resolveDocumentMedia('docs/guide.md', 'https://app.example.test/img/logo.webp', {
        publicPrefix: '/img/',
        publicOrigins: ['https://app.example.test'],
      }),
    ).toEqual({
      state: 'public',
      url: '/img/logo.webp',
      kind: 'image',
    });

    /* Unified SVG refusal across repository files, publicPrefix, and data URLs. */
    const svgLocal = resolveDocumentMedia('docs/guide.md', 'assets/guide/diagram.svg');
    expect(svgLocal.state).toBe('refused');
    if (svgLocal.state === 'refused') {
      expect(svgLocal.reason).toBe('type');
      expect(svgLocal.message).toContain('SVG is not allowed');
    }

    const svgPublic = resolveDocumentMedia('docs/guide.md', '/img/logo.svg', {
      publicPrefix: '/img/',
    });
    expect(svgPublic.state).toBe('refused');
    if (svgPublic.state === 'refused') {
      expect(svgPublic.reason).toBe('type');
      expect(svgPublic.message).toContain('SVG is not allowed');
    }

    const svgData = resolveDocumentMedia(
      'docs/guide.md',
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    );
    expect(svgData.state).toBe('refused');
    if (svgData.state === 'refused') {
      expect(svgData.reason).toBe('type');
      expect(svgData.message).toContain('SVG data URLs are not allowed');
    }

    /* Security boundaries: traversal, schemes, hidden folders, absolute paths, and bad encodings. */
    expect(resolveDocumentMedia('docs/guide.md', '')).toMatchObject({
      state: 'refused',
      reason: 'empty',
    });
    expect(
      resolveDocumentMedia('docs/guide.md', 'http://example.com/a.png'),
    ).toMatchObject({ state: 'refused', reason: 'scheme' });
    expect(resolveDocumentMedia('docs/guide.md', 'javascript:alert(1)')).toMatchObject({
      state: 'refused',
      reason: 'scheme',
    });
    expect(resolveDocumentMedia('docs/guide.md', '/etc/passwd.png')).toMatchObject({
      state: 'refused',
      reason: 'absolute',
    });
    expect(resolveDocumentMedia('docs/guide.md', '../src/secret.png')).toMatchObject({
      state: 'refused',
      reason: 'outside',
    });
    expect(resolveDocumentMedia('docs/guide.md', '../../outside.png')).toMatchObject({
      state: 'refused',
      reason: 'outside',
    });
    expect(resolveDocumentMedia('docs/guide.md', 'assets/.hidden/a.png')).toMatchObject({
      state: 'refused',
      reason: 'name',
    });
    expect(resolveDocumentMedia('docs/guide.md', 'assets\\a.png')).toMatchObject({
      state: 'refused',
      reason: 'name',
    });
    expect(resolveDocumentMedia('docs/guide.md', 'assets/%ZZ.png')).toMatchObject({
      state: 'refused',
      reason: 'name',
    });
  });

  test('a sound is known by its bytes, and text or another format under its name is not', () => {
    const headers = {
      mp3: SOUNDS.taggedMp3,
      m4a: SOUNDS.m4a,
      aac: SOUNDS.aac,
      wav: SOUNDS.wav,
      flac: SOUNDS.flac,
      ogg: SOUNDS.ogg,
      opus: SOUNDS.opus,
    } as const;
    for (const [ext, header] of Object.entries(headers)) {
      expect([ext, sniffMediaBytes(header)]).toEqual([ext, ext]);
      const names = Object.keys(headers).filter((name) => mediaBytesMatch(name, header));
      /* Opus is a stream in an Ogg file, so such a file may have either name. */
      expect(names).toEqual(ext === 'opus' ? ['ogg', 'opus'] : [ext]);
      expect(
        mediaBytesMatch(ext, new TextEncoder().encode('Not a sound at all, only text')),
      ).toBe(false);
      expect(mediaBytesMatch(ext, new Uint8Array())).toBe(false);
    }
    expect(sniffMediaBytes(SOUNDS.bareMp3)).toBe('mp3');
    expect(mediaBytesMatch('mp3', SOUNDS.bareMp3)).toBe(true);
    /* A video of the same container stays a video, and a recorder's general brand is no obstacle to .m4a. */
    expect(sniffMediaBytes(SOUNDS.mp4)).toBe('mp4');
    expect(mediaBytesMatch('m4a', SOUNDS.mp4)).toBe(true);
    /* UTF-16 text and a JPEG begin with 0xff too. */
    expect(mediaBytesMatch('mp3', new Uint8Array([0xff, 0xfe, 0x41, 0]))).toBe(false);
    expect(mediaBytesMatch('aac', new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(false);
  });

  test('the time of an address is read for a video and a sound, and refused when nobody can read it', () => {
    const at = (fragment: string, file = 'take.mp4') =>
      resolveDocumentMedia('docs/guide.md', `assets/guide/${file}${fragment}`);
    const times = {
      '#t=5': { start: 5, end: null },
      '#t=5,8': { start: 5, end: 8 },
      '#t=,8': { start: 0, end: 8 },
      '#t=00:05': { start: 5, end: null },
      '#t=1:02:03.5': { start: 3723.5, end: null },
      '#t=npt:5%2C8': { start: 5, end: 8 },
      '#t=1&t=2': { start: 2, end: null },
    };
    for (const [fragment, time] of Object.entries(times))
      expect(at(fragment)).toEqual({
        state: 'repository',
        path: 'docs/assets/guide/take.mp4',
        kind: 'video',
        time,
      });
    expect(at('#t=5', 'take.mp3')).toMatchObject({ kind: 'audio', time: { start: 5 } });
    expect(
      resolveDocumentMedia('docs/guide.md', 'https://example.com/a.mp4#t=5'),
    ).toEqual({
      state: 'public',
      url: 'https://example.com/a.mp4#t=5',
      kind: 'video',
      time: { start: 5, end: null },
    });
    for (const fragment of ['', '#chapter', '#xywh=1,2,3,4'])
      expect(at(fragment)).not.toHaveProperty('time');
    /* A picture has no time, so its fragment says nothing. */
    expect(at('#t=x', 'shot.png')).toMatchObject({ state: 'repository', kind: 'image' });

    for (const fragment of [
      '#t=x',
      '#t=',
      '#t=5,',
      '#t=,',
      '#t=1,2,3',
      '#t=-5',
      '#t=0:05',
    ])
      expect(at(fragment)).toMatchObject({
        state: 'refused',
        reason: 'time',
        message: expect.stringContaining('cannot be read'),
      });
    for (const fragment of ['#t=8,5', '#t=5,5', '#t=,0'])
      expect(at(fragment)).toMatchObject({
        state: 'refused',
        reason: 'time',
        message: expect.stringContaining('ends no later than it starts'),
      });
  });

  test('a link to a moment is named with its words, apart from images and links without a time', () => {
    const markdown = [
      '# Guide',
      '',
      'See [0:05, the `row` blinks](assets/guide/take.mp4#t=5) and [all of it](assets/guide/take.mp4).',
      '![The take](assets/guide/take.mp4#t=5) [a section](other.md#t=5) `[code](a.mp4#t=5)`',
      '```',
      '[fenced](a.mp4#t=5)',
      '```',
      '[![Poster](assets/guide/shot.png)](assets/guide/take.mp4#t=5,8) [bad](assets/guide/take.mp4#t=x)',
    ].join('\n');
    const moments = documentMediaMoments('docs/guide.md', markdown);
    expect(moments.map(({ text, line }) => [text, line])).toEqual([
      ['0:05, the `row` blinks', 3],
      ['![Poster](assets/guide/shot.png)', 8],
      ['bad', 8],
    ]);
    expect(moments[0]).toMatchObject({
      src: 'assets/guide/take.mp4#t=5',
      ref: { path: 'docs/assets/guide/take.mp4', time: { start: 5, end: null } },
    });
    expect(moments[1]?.ref).toMatchObject({ time: { start: 5, end: 8 } });
    expect(moments[2]?.ref).toMatchObject({ state: 'refused', reason: 'time' });
    expect(documentMediaMentions(markdown).map(({ alt }) => alt)).toEqual([
      'The take',
      'Poster',
    ]);
  });

  test('documentMediaMentions skips frontmatter, nested fences, and inline code spans', () => {
    const markdown = [
      '---',
      'title: Demo',
      'description: ![frontmatter](assets/skip.png)',
      '---',
      '',
      'Inline example `![inline](assets/skip.png)` is ignored.',
      '',
      '````markdown',
      '```',
      '![fenced](assets/skip.png)',
      '```',
      '````',
      '',
      '![Before shot](assets/demo/before.png "before")',
      "![After shot](<assets/demo/after.webp> 'after')",
    ].join('\n');

    expect(documentMediaMentions(markdown)).toEqual([
      {
        alt: 'Before shot',
        src: 'assets/demo/before.png',
        title: 'before',
        line: 14,
      },
      {
        alt: 'After shot',
        src: 'assets/demo/after.webp',
        title: 'after',
        line: 15,
      },
    ]);
  });
});

describe('devkit doc check, devkit doc attach, and quality check integration', () => {
  test('a sound of a document is accepted, attached, and refused when its bytes are not one', async () => {
    const root = await seedRepo({
      'docs/guide.md': '# Guide\n\n![The first take](assets/guide/take.mp3)\n',
      'docs/assets/guide/take.mp3': SOUNDS.taggedMp3,
      'voice.opus': SOUNDS.opus,
    });
    expect(await runDoc(root, ['check'])).toMatchObject({ code: 0, stderr: '' });
    const attached = await runDoc(root, ['attach', 'docs/guide.md', 'voice.opus']);
    expect(attached.code).toBe(0);
    expect(attached.stdout).toContain('(assets/guide/voice.opus)');

    await writeFile(path.join(root, 'docs/assets/guide/take.mp3'), 'only text');
    const refused = await runDoc(root, ['check']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('contents do not match .mp3 signature');
  });

  test('a moment past the end of its file, without a file or without a length is refused', async () => {
    const root = await seedRepo({
      'docs/assets/guide/take.wav': silence(8),
      'docs/assets/guide/film.mp4': SHORT_SOUND_FILM,
      'docs/assets/guide/cut.mp4': SOUNDS.mp4,
      'docs/guide.md': [
        '# Guide',
        '',
        '![The take](assets/guide/take.wav#t=5) [0:05](assets/guide/take.wav#t=5)',
        /* The end is rounded up, and the film goes on after its sound. */
        '[to the end](assets/guide/take.wav#t=5,8.4) [film](assets/guide/film.mp4#t=00:07)',
        '[no time, no length asked](assets/guide/cut.mp4)',
      ].join('\n'),
    });
    expect(await runDoc(root, ['check'])).toMatchObject({ code: 0, stderr: '' });

    await writeFile(
      path.join(root, 'docs/guide.md'),
      [
        '![embedded](assets/guide/take.wav#t=8)',
        '[late](assets/guide/film.mp4#t=9)',
        '[long](assets/guide/take.wav#t=5,60)',
        '[absent](assets/guide/none.mp4#t=5)',
        '[unread](assets/guide/take.wav#t=x)',
        '[cut](assets/guide/cut.mp4#t=5)',
      ].join('\n'),
    );
    const refused = await runDoc(root, ['check', '--json']);
    expect(refused.code).toBe(1);
    const report = DevkitCliOutputSchemas.doc.parse(JSON.parse(refused.stdout));
    if (report.schema !== 'document-check/v1') throw new Error('not a check');
    expect(report.links).toEqual([]);
    expect(report.media.map(({ line, message }) => [line, message])).toEqual([
      [
        1,
        'the moment 8 s is past the end, the file lasts 8 s: docs/assets/guide/take.wav',
      ],
      [
        2,
        'the moment 9 s is past the end, the file lasts 8 s: docs/assets/guide/film.mp4',
      ],
      [
        3,
        'the range ends at 60 s, past the end, the file lasts 8 s: docs/assets/guide/take.wav',
      ],
      [4, 'file does not exist: docs/assets/guide/none.mp4'],
      [5, expect.stringContaining('Time #t=x cannot be read')],
      [
        6,
        expect.stringContaining(
          'length cannot be read, so the moment 5 s is not checked',
        ),
      ],
    ]);
  });

  test('devkit doc check validates blocks, media, and local links together and emits document-check/v1 JSON', async () => {
    const root = await seedRepo({
      'docs/other.md': '# Target\n',
      'docs/assets/guide/real.png': PNG_BYTES,
      'docs/guide.md': [
        '# Guide',
        '',
        'See [other](./other.md) and [external](https://example.com).',
        '',
        '```callout',
        '{"body":"Valid callout"}',
        '```',
        '',
        '![Real capture](assets/guide/real.png)',
      ].join('\n'),
    });

    const clean = await runDoc(root, ['check']);
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain('✅ doc check: 2 file(s) verified');
    expect(clean.stderr).toBe('');

    const cleanJson = await runDoc(root, ['check', '--json']);
    expect(cleanJson.code).toBe(0);
    const parsedClean = DevkitCliOutputSchemas.doc.parse(JSON.parse(cleanJson.stdout));
    expect(parsedClean).toMatchObject({
      schema: 'document-check/v1',
      checkedFiles: 2,
      findingsCount: 0,
    });

    /* Introduce broken block, retired base-* block, SVG media, traversal, disguised PNG, and broken local link. */
    await writeFile(path.join(root, 'docs/assets/guide/fake.png'), '<html>bad</html>');
    await writeFile(
      path.join(root, 'docs/broken.md'),
      [
        '# Broken',
        '',
        'See [missing](./does-not-exist.md).',
        '',
        '```base-metrics',
        '{"items":[{"label":"Old","value":"1"}]}',
        '```',
        '',
        '![Vector](assets/guide/icon.svg)',
        '![Outside](../outside.png)',
        '![Missing](assets/guide/absent.png)',
        '![Disguised](assets/guide/fake.png)',
      ].join('\n'),
    );

    const broken = await runDoc(root, ['check', 'docs/broken.md']);
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain('retired block name "base-metrics" — use "metrics"');
    expect(broken.stderr).toContain('SVG is not allowed');
    expect(broken.stderr).toContain('outside documentation root');
    expect(broken.stderr).toContain('file does not exist: docs/assets/guide/absent.png');
    expect(broken.stderr).toContain(
      'contents do not match .png signature: docs/assets/guide/fake.png',
    );
    expect(broken.stderr).toContain('broken local link: target does not exist');

    const brokenJson = await runDoc(root, ['check', 'docs/broken.md', '--json']);
    expect(brokenJson.code).toBe(1);
    const parsedBroken = DevkitCliOutputSchemas.doc.parse(JSON.parse(brokenJson.stdout));
    expect(parsedBroken).toMatchObject({
      schema: 'document-check/v1',
      checkedFiles: 1,
      findingsCount: 6,
    });
  });

  test('devkit doc attach copies media into <docs>/assets/<doc>/, supports --compare, reuses identical bytes, and refuses SVG/conflicts/disguised files', async () => {
    const root = await seedRepo({
      'docs/backlog/in-progress/2026-12-27-demo.md': '# Demo task\n',
    });
    const staging = await tempRoot('doc-attach-sources-');
    const beforePath = path.join(staging, 'before shot.png');
    const afterPath = path.join(staging, 'after-shot.webp');
    const svgPath = path.join(staging, 'diagram.svg');
    const disguisedPath = path.join(staging, 'fake.png');
    const conflictingPath = path.join(staging, 'conflict-dir/before shot.png');
    await mkdir(path.dirname(conflictingPath), { recursive: true });
    await writeFile(beforePath, PNG_BYTES);
    await writeFile(afterPath, WEBP_BYTES);
    await writeFile(svgPath, '<svg></svg>');
    await writeFile(disguisedPath, '<html>not a png</html>');
    await writeFile(conflictingPath, PNG_BYTES_ALT);

    const attached = await runDoc(root, [
      'attach',
      'docs/backlog/in-progress/2026-12-27-demo.md',
      beforePath,
      afterPath,
      '--compare',
      '--json',
    ]);
    expect(attached.code).toBe(0);
    const parsed = DevkitCliOutputSchemas.doc.parse(JSON.parse(attached.stdout));
    expect(parsed).toMatchObject({
      schema: 'document-attach/v1',
      doc: 'docs/backlog/in-progress/2026-12-27-demo.md',
      dir: 'docs/assets/2026-12-27-demo',
    });
    if (parsed.schema === 'document-attach/v1') {
      expect(parsed.markdown).toBe(
        [
          '![before shot](../../assets/2026-12-27-demo/before-shot.png "before")',
          '![after shot](../../assets/2026-12-27-demo/after-shot.webp "after")',
        ].join('\n'),
      );
      expect(parsed.attached.map((entry) => entry.reused)).toEqual([false, false]);
    }
    const stored = await readFile(
      path.join(root, 'docs/assets/2026-12-27-demo/before-shot.png'),
    );
    expect(new Uint8Array(stored)).toEqual(PNG_BYTES);

    /* Identical bytes are reused cleanly. */
    const repeat = await runDoc(root, [
      'attach',
      'docs/backlog/in-progress/2026-12-27-demo.md',
      beforePath,
      '--caption',
      'Custom caption',
      '--json',
    ]);
    expect(repeat.code).toBe(0);
    expect(JSON.parse(repeat.stdout)).toMatchObject({
      schema: 'document-attach/v1',
      attached: [{ reused: true }],
      markdown: '![Custom caption](../../assets/2026-12-27-demo/before-shot.png)',
    });

    /* Different bytes under the same name are refused without overwriting. */
    const conflict = await runDoc(root, [
      'attach',
      'docs/backlog/in-progress/2026-12-27-demo.md',
      conflictingPath,
    ]);
    expect(conflict.code).toBe(2);
    expect(conflict.stderr).toContain('already exists with different content');

    /* SVG, disguised files, and invalid --compare counts are refused. */
    const svgRefusal = await runDoc(root, [
      'attach',
      'docs/backlog/in-progress/2026-12-27-demo.md',
      svgPath,
    ]);
    expect(svgRefusal.code).toBe(2);
    expect(svgRefusal.stderr).toContain('SVG is not allowed');

    const disguisedRefusal = await runDoc(root, [
      'attach',
      'docs/backlog/in-progress/2026-12-27-demo.md',
      disguisedPath,
    ]);
    expect(disguisedRefusal.code).toBe(2);
    expect(disguisedRefusal.stderr).toContain('contents do not match .png signature');

    const compareCount = await runDoc(root, [
      'attach',
      'docs/backlog/in-progress/2026-12-27-demo.md',
      beforePath,
      '--compare',
    ]);
    expect(compareCount.code).toBe(2);
    expect(compareCount.stderr).toContain('requires exactly two files');
  });

  test('devkit quality check enforces document media (including symlink refusal) automatically', async () => {
    const root = await seedRepo({
      'src/index.ts': 'export const ok = true;\n',
      'outside/secret.png': PNG_BYTES,
      'docs/guide.md': '# Guide\n\n![Linked](assets/guide/linked.png)\n',
    });
    await typecheckedBy(root, ['src/**/*']);
    await mkdir(path.join(root, 'docs/assets/guide'), { recursive: true });
    await symlink(
      path.join(root, 'outside/secret.png'),
      path.join(root, 'docs/assets/guide/linked.png'),
    );

    const runQuality = async () => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runSemanticCli(['check'], {
        cwd: root,
        packageRoot: PACKAGE_ROOT,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };

    const red = await runQuality();
    expect(red.code).toBe(1);
    expect(red.out).toContain('→ document media');
    expect(red.err).toContain('symbolic link is not allowed in document media');
    expect(red.err).toContain('❌ quality: document media failed');

    await writeFile(path.join(root, 'docs/assets/guide/real.png'), PNG_BYTES);
    await writeFile(
      path.join(root, 'docs/guide.md'),
      '# Guide\n\n![Real](assets/guide/real.png)\n',
    );
    const green = await runQuality();
    expect(green.code).toBe(0);
    expect(green.out).toContain('✅ document media: 1 file(s) verified');
  });
});
