import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { prepareProductReleaseVersion } from '../src/product/product-version-preparation.ts';
import {
  RELEASE_CONTENT_MAX_BYTES,
  RELEASE_NOTES_MAX_CHARS,
} from '../src/release/content-contract.ts';
import type { ReleaseUnit } from '../src/release/unit-contract.ts';

const tempRoot = temporaryRoots();

async function createRepo(input: {
  version: string;
  changelog: string;
  tagExisting?: boolean;
}) {
  const root = await tempRoot('devkit-content-bounds-');
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'test@example.com');
  await git(root, 'config', 'user.name', 'Test User');
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        identity: { repositoryId: 'example/app', project: 'app' },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'example-app',
        version: input.version,
        release: { kind: 'patch', audience: [], migration: '' },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(root, 'CHANGELOG.md'), input.changelog);
  await writeFile(path.join(root, 'src.txt'), 'v1\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '--quiet', '-m', 'Initial commit');
  if (input.tagExisting) {
    await git(root, 'tag', '-a', `v${input.version}`, '-m', `app ${input.version}`);
    await writeFile(path.join(root, 'src.txt'), 'v2\n');
    await git(root, 'add', 'src.txt');
    await git(root, 'commit', '--quiet', '-m', 'Change app');
  }
  return root;
}

const unit: ReleaseUnit = {
  id: 'app',
  kind: 'application',
  manifest: 'package.json',
  changelog: 'CHANGELOG.md',
  shippingPaths: ['src.txt'],
  targets: ['app'],
  members: [],
  tagPrefix: 'v',
  versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
};

describe('prepareProductReleaseVersion validates ReleaseContentSchema bounds before writing', () => {
  test('refuses oversized Unreleased notes (>32768 chars) before mutating files, committing or tagging', async () => {
    const oversized = `- ${'a'.repeat(RELEASE_NOTES_MAX_CHARS + 500)}\n`;
    const root = await createRepo({
      version: '2026.11.28.1',
      changelog: `# Changelog\n\n## Unreleased\n\n${oversized}\n## 2026.11.28.1 — 2026-11-28\n\n- Initial release.\n`,
      tagExisting: true,
    });
    const beforeHead = await git(root, 'rev-parse', 'HEAD');
    const beforeTags = await git(root, 'tag', '--list');
    const beforeChangelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    let admitCalled = false;

    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit,
        now: new Date('2026-11-29T12:00:00Z'),
        admitNaming: async () => {
          admitCalled = true;
        },
      }),
    ).rejects.toThrow(/release-content-notes-too-long.*32768/);

    expect(admitCalled).toBe(false);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(beforeHead);
    expect(await git(root, 'tag', '--list')).toBe(beforeTags);
    expect(await readFile(path.join(root, 'CHANGELOG.md'), 'utf8')).toBe(beforeChangelog);
    expect(await git(root, 'status', '--porcelain')).toBe('');
  });

  test('refuses notes that fit 32768 chars but exceed 65536 UTF-8 JSON bytes before tagging', async () => {
    // 3-byte star symbol (\u2605): 1 UTF-16 code unit each -> 23_000 chars <= 32_768,
    // while serialized UTF-8 byte length is ~69_000 > 65_536.
    const multiByteNotes = `- ${'\u2605'.repeat(23_000)}\n`;
    expect(multiByteNotes.trim().length).toBeLessThanOrEqual(RELEASE_NOTES_MAX_CHARS);
    expect(Buffer.byteLength(multiByteNotes, 'utf8')).toBeGreaterThan(
      RELEASE_CONTENT_MAX_BYTES,
    );
    const root = await createRepo({
      version: '2026.11.28.1',
      changelog: `# Changelog\n\n## Unreleased\n\n${multiByteNotes}\n## 2026.11.28.1 — 2026-11-28\n\n- Initial release.\n`,
      tagExisting: true,
    });
    const beforeHead = await git(root, 'rev-parse', 'HEAD');
    const beforeTags = await git(root, 'tag', '--list');

    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit,
        now: new Date('2026-11-29T12:00:00Z'),
        admitNaming: async () => {},
      }),
    ).rejects.toThrow(/release-content-too-large.*65536/);

    expect(await git(root, 'rev-parse', 'HEAD')).toBe(beforeHead);
    expect(await git(root, 'tag', '--list')).toBe(beforeTags);
    expect(await git(root, 'status', '--porcelain')).toBe('');
  });

  test('also refuses oversized notes on the first untagged release before creating the tag', async () => {
    const oversized = `- ${'b'.repeat(RELEASE_NOTES_MAX_CHARS + 10)}\n`;
    const root = await createRepo({
      version: '2026.11.29.1',
      changelog: `# Changelog\n\n## 2026.11.29.1 — 2026-11-29\n\n${oversized}`,
      tagExisting: false,
    });
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit,
        admitNaming: async () => {},
      }),
    ).rejects.toThrow(/release-content-notes-too-long/);
    expect(await git(root, 'tag', '--list')).toBe('');
  });

  test('admits and tags normal-sized notes without error', async () => {
    const root = await createRepo({
      version: '2026.11.28.1',
      changelog:
        '# Changelog\n\n## Unreleased\n\nSmall concise fix for the application.\n\n- Small concise fix.\n\n## 2026.11.28.1 — 2026-11-28\n\nInitial application release.\n\n- Initial release.\n',
      tagExisting: true,
    });
    const prepared = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit,
      now: new Date('2026-11-29T12:00:00Z'),
      admitNaming: async () => {},
    });
    expect(prepared.status).toBe('bumped');
    expect(prepared.version).toBe('2026.11.29.1');
  });

  test('reads committed .passport.json from HEAD rather than working tree and refuses invalid committed passport', async () => {
    const longRepoId = `owner/${'a'.repeat(170)}`;
    const root = await createRepo({
      version: '2026.11.28.1',
      changelog:
        '# Changelog\n\n## Unreleased\n\nSmall concise fix for the application.\n\n- Small concise fix.\n\n## 2026.11.28.1 — 2026-11-28\n\nInitial application release.\n\n- Initial release.\n',
      tagExisting: true,
    });
    /* Commit a broken JSON .passport.json in HEAD and confirm naming fails closed instead of falling back. */
    await writeFile(path.join(root, '.passport.json'), '{not-valid-json');
    await git(root, 'add', '.passport.json');
    await git(root, 'commit', '--quiet', '-m', 'Break passport json');
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit,
        now: new Date('2026-11-29T12:00:00Z'),
        admitNaming: async () => {},
      }),
    ).rejects.toThrow(/release-content-passport-invalid/);

    /* Commit a valid long repositoryId in HEAD, then corrupt working tree .passport.json: HEAD wins. */
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: longRepoId, project: 'app' },
      }),
    );
    await git(root, 'add', '.passport.json');
    await git(root, 'commit', '--quiet', '-m', 'Commit long repositoryId');
    await writeFile(path.join(root, '.passport.json'), '{corrupt-working-tree');
    const prepared = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit,
      now: new Date('2026-11-29T12:00:00Z'),
      admitNaming: async () => {},
    });
    expect(prepared.status).toBe('bumped');
  });
});
