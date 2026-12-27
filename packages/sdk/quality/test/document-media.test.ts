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
    ]);

    expect(documentMediaOf('hero.webp')?.kind).toBe('image');
    expect(documentMediaOf('walkthrough.MP4')?.kind).toBe('video');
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
