import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../../release/src/devkit-cli.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { drawPng, findChromium } from '../src/evidence-collage/chromium.ts';
import { EvidenceCollageSchema, makeCollage } from '../src/evidence-collage/collage.ts';
import { readCollageImage } from '../src/evidence-collage/image.ts';

const tempRoot = temporaryRoots();

const svg = (width: number, height: number, color = '#251f1c') =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${color}"/></svg>`;

/** An account of its own: its home, its cache and a request in it. */
async function account(request: object, files: Record<string, string>) {
  const home = await tempRoot('collage-');
  await mkdir(path.join(home, 'work'));
  for (const [name, content] of Object.entries(files))
    await writeFile(path.join(home, 'work', name), content);
  const file = path.join(home, 'work', 'proof.json');
  await writeFile(file, JSON.stringify(request));
  return { home, file, environment: { HOME: home, PATH: '' } };
}

/** A browser that writes the picture it was asked for, or says why it does not. */
async function browserIn(home: string, body: string): Promise<string> {
  const file = path.join(home, 'browser');
  await writeFileExactMode(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}
const DRAWS =
  'for word in "$@"; do case "$word" in --screenshot=*) echo drawn > "${word#--screenshot=}";; esac; done';

const PAIRS = {
  title: 'Responsive proof',
  pairs: [
    {
      name: 'Analytics <mobile>',
      viewport: '390x844',
      before: 'mobile-before.svg',
      after: 'mobile-after.svg',
    },
    { name: 'Аналитика', before: 'desktop-before.svg', after: 'desktop-after.svg' },
  ],
};
const PICTURES = {
  'mobile-before.svg': svg(390, 844),
  'mobile-after.svg': svg(390, 844, '#2d6a4f'),
  'desktop-before.svg': svg(1920, 1080),
  'desktop-after.svg': svg(1920, 1080, '#2d6a4f'),
};

describe('pictures of before and after stand side by side', () => {
  test('each pair in its own pixels, and all of them on one sheet', async () => {
    const { home, file, environment } = await account(PAIRS, PICTURES);
    const collage = await makeCollage(file, { environment, svgOnly: true });
    expect(collage.folder).toBe(
      path.join(home, '.cache/stitchdevkit/collages/responsive-proof'),
    );
    expect(collage.pairs.map(({ pixels }) => pixels)).toEqual([
      { width: 390, height: 844 },
      { width: 1920, height: 1080 },
    ]);
    expect(collage.pairs.map(({ previewScale }) => previewScale)).toEqual([1, 0.375]);
    const [mobile, desktop, sheet] = await Promise.all(
      [...collage.pairs.map(({ compare }) => compare), collage.sheet].map((drawn) =>
        readFile(drawn.svg, 'utf8'),
      ),
    );
    expect(mobile).toContain('width="840" height="964"');
    expect(mobile).toContain('Analytics &lt;mobile&gt;');
    expect(mobile).toContain('>BEFORE<');
    expect(desktop).toContain('width="3900" height="1200"');
    expect(sheet).toContain('preview 37.5% · no crop');
    expect(sheet).toContain('viewport 390x844');
    expect((await readdir(collage.folder)).sort()).toEqual([
      'compare-01-analytics-mobile.svg',
      'compare-02-pair.svg',
      'proof-manifest.json',
      'proof-sheet.svg',
    ]);
    expect(collage.sheet).toMatchObject({ png: null, pngError: null });
    const kept = await readFile(path.join(collage.folder, 'proof-manifest.json'), 'utf8');
    expect(EvidenceCollageSchema.parse(JSON.parse(kept))).toEqual(collage);
  });

  test('the words over the pictures are those of the request', async () => {
    const { file, environment } = await account(
      { ...PAIRS, labels: { before: 'до', after: 'после' } },
      PICTURES,
    );
    const { sheet } = await makeCollage(file, { environment, svgOnly: true });
    const drawn = await readFile(sheet.svg, 'utf8');
    expect(drawn).toContain('>ДО<');
    expect(drawn).toContain('>ПОСЛЕ<');
  });

  test('a pair of two sizes, a wrong request and a folder outside the cache write nothing', async () => {
    const pair = { name: 'Mismatch', before: 'a.svg', after: 'b.svg' };
    const files = { 'a.svg': svg(390, 844), 'b.svg': svg(391, 844) };
    const cases: [object, string][] = [
      [{ pairs: [pair] }, 'before 390×844px, after 391×844px'],
      [{ pairs: [] }, 'collage-request-invalid'],
      [{ pairs: [{ ...pair, after: '' }] }, 'collage-request-invalid'],
      [{ pairs: [{ ...pair, after: 'a.svg' }], outputDir: '../out' }, 'must be inside'],
      [{ pairs: [{ ...pair, after: 'proof.json' }] }, 'collage-image-unreadable'],
    ];
    for (const [request, reason] of cases) {
      const { home, file, environment } = await account(request, files);
      await expect(makeCollage(file, { environment, svgOnly: true })).rejects.toThrow(
        reason,
      );
      expect(await readdir(home)).toEqual(['work']);
    }
  });

  test('another folder of the cache is taken', async () => {
    const { home, file, environment } = await account(
      { ...PAIRS, outputDir: '../.cache/shots/one' },
      PICTURES,
    );
    const { folder } = await makeCollage(file, { environment, svgOnly: true });
    expect(folder).toBe(path.join(home, '.cache/shots/one'));
  });
});

describe('a picture is measured by its content', () => {
  const bytes = (
    length: number,
    parts: readonly [number, readonly number[] | string][],
  ) => {
    const file = Buffer.alloc(length);
    for (const [at, part] of parts)
      (typeof part === 'string' ? Buffer.from(part) : Buffer.from([...part])).copy(
        file,
        at,
      );
    return file;
  };
  const RIFF: [number, string][] = [
    [0, 'RIFF'],
    [8, 'WEBP'],
  ];
  const cases: [string, Buffer, string, number, number][] = [
    [
      'png',
      bytes(24, [
        [0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
        [16, [0, 0, 2, 0, 0, 0, 1, 1]],
      ]),
      'image/png',
      512,
      257,
    ],
    [
      'jpg',
      bytes(24, [
        [0, [0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 1, 0xff, 0xc2, 0, 8, 8, 1, 0, 2, 0]],
      ]),
      'image/jpeg',
      512,
      256,
    ],
    [
      'webp of a browser',
      bytes(30, [...RIFF, [12, 'VP8X'], [24, [0x7f, 0x07, 0, 0x37, 0x04, 0]]]),
      'image/webp',
      1920,
      1080,
    ],
    [
      'lossless webp',
      /* 1919 and 1079 in 14 bits each. */
      bytes(30, [...RIFF, [12, 'VP8L'], [20, [0x2f, 0x7f, 0xc7, 0x0d, 0x01]]]),
      'image/webp',
      1920,
      1080,
    ],
    [
      'webp with loss',
      bytes(34, [
        ...RIFF,
        [12, 'VP8 '],
        [23, [0x9d, 0x01, 0x2a, 0x80, 0x07, 0x38, 0x04]],
      ]),
      'image/webp',
      1920,
      1080,
    ],
    [
      'svg by its box',
      Buffer.from('<svg stroke-width="3" viewBox="0 0 24 12"></svg>'),
      'image/svg+xml',
      24,
      12,
    ],
  ];
  for (const [name, content, mime, width, height] of cases)
    test(name, async () => {
      const file = path.join(await tempRoot('collage-image-'), 'picture');
      await writeFile(file, content);
      expect(await readCollageImage(file)).toMatchObject({ mime, width, height });
    });
});

describe('the browser that draws', () => {
  test('is the newest headless shell of Playwright before its Chromium, in both caches', async () => {
    for (const [cache, shell, whole] of [
      [
        'Library/Caches/ms-playwright',
        'chrome-headless-shell-mac-arm64/chrome-headless-shell',
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      ],
      [
        '.cache/ms-playwright',
        'chrome-headless-shell-linux64/chrome-headless-shell',
        'chrome-linux64/chrome',
      ],
    ] as const) {
      const home = await tempRoot('collage-browser-');
      const at = (folder: string, file: string) => path.join(home, cache, folder, file);
      const newest = at('chromium_headless_shell-1255', shell);
      const chromium = at('chromium-1300', whole);
      for (const file of [at('chromium_headless_shell-999', shell), newest, chromium]) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, '');
      }
      expect(await findChromium({ HOME: home, PATH: '' })).toBe(newest);
    }
  });

  test('is the one the environment names, and a wrong name is refused', async () => {
    const home = await tempRoot('collage-browser-');
    const own = await browserIn(home, DRAWS);
    const named = (file: string) =>
      findChromium({ HOME: home, PATH: '', PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: file });
    expect(await named(own)).toBe(own);
    await expect(named(path.join(home, 'gone'))).rejects.toThrow(
      'collage-browser-missing',
    );
  });

  test('has an empty profile, and a picture it did not make has its reason', async () => {
    const home = await tempRoot('collage-browser-');
    const png = path.join(home, 'out.png');
    const size = { width: 10, height: 10 };
    const draw = async (body: string, of = size) =>
      drawPng(path.join(home, 'in.svg'), png, of, await browserIn(home, body));
    expect(await draw(DRAWS, { width: 16_001, height: 1 })).toContain('is larger than');
    expect(await draw('echo broken >&2; exit 3')).toBe('broken');
    expect(await draw('exit 0')).toContain('ended without the picture');
    expect(await draw(`${DRAWS}\necho "$@" > "${home}/said"`)).toBeNull();
    const said = await readFile(path.join(home, 'said'), 'utf8');
    const profile = /--user-data-dir=(\S+)/u.exec(said)?.[1] ?? '';
    expect(profile).toContain('devkit-collage-');
    await expect(readdir(profile)).rejects.toThrow('ENOENT');
    expect(said).toContain('--window-size=10,10');
  });
});

test('devkit evidence collage prints the pictures, and one that is missing is an error', async () => {
  const { home, file, environment } = await account(PAIRS, PICTURES);
  const run = async (args: readonly string[], env: Record<string, string>) => {
    let stdout = '';
    let stderr = '';
    const code = await runDevkitCli({
      args: ['evidence', 'collage', ...args],
      cwd: path.dirname(file),
      env: { ...environment, ...env },
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
    });
    return { code, stdout, stderr };
  };
  const named = (browser: string) => ({ PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: browser });
  const drawn = await run(['proof.json'], named(await browserIn(home, DRAWS)));
  expect(drawn).toMatchObject({ code: 0, stderr: '' });
  expect(
    drawn.stdout
      .trim()
      .split('\n')
      .map((line) => path.basename(line)),
  ).toEqual([
    'compare-01-analytics-mobile.png',
    'compare-02-pair.png',
    'proof-sheet.png',
  ]);
  const failed = await run(['proof.json'], named(await browserIn(home, 'exit 1')));
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain('proof-sheet.svg has no PNG');
  const vector = await run(['proof.json', '--svg-only', '--json'], {});
  expect(vector.code).toBe(0);
  expect(EvidenceCollageSchema.parse(JSON.parse(vector.stdout)).browser).toBeNull();
  expect(await run(['proof.json', 'more.json'], {})).toMatchObject({ code: 2 });
});
