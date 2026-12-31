import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  breaksConsumers,
  describeReleaseReadiness,
  describeReleaseReadinessWarnings,
  inspectReleaseReadiness,
  registeredVersions,
  releaseReadinessFailed,
} from '../scripts/release-readiness.ts';
import { git } from './fixtures/git.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const FIXED_READING = String.fromCodePoint(
  0x0418,
  0x0441,
  0x043f,
  0x0440,
  0x0430,
  0x0432,
  0x043b,
  0x0435,
  0x043d,
  0x043e,
  0x20,
  0x0447,
  0x0442,
  0x0435,
  0x043d,
  0x0438,
  0x0435,
);
const OLD_ENTRY = String.fromCodePoint(
  0x0421,
  0x0442,
  0x0430,
  0x0440,
  0x0430,
  0x044f,
  0x20,
  0x0437,
  0x0430,
  0x043f,
  0x0438,
  0x0441,
  0x044c,
);

const tempRoot = temporaryRoots();

/** A suite at one published version, with one shipping file in it. */
async function publishedSuite(version: string): Promise<string> {
  const root = await tempRoot('devkit-readiness-');
  await mkdir(path.join(root, 'packages/sdk/release/src'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), `{"version":"${version}"}\n`);
  await writeFile(
    path.join(root, 'packages/sdk/CHANGELOG.md'),
    `# Changelog\n\n## ${version} — 2026-08-21\n\n- shipped\n`,
  );
  await writeFile(
    path.join(root, 'packages/sdk/release/src/index.ts'),
    'export const a = 1;\n',
  );
  await mkdir(path.join(root, 'traffic-switch'), { recursive: true });
  await writeFile(path.join(root, 'traffic-switch/main.go'), 'package main\n');
  /*
   * The declaration, because readiness asks it which product a release reports
   * itself under. A suite without one is a real refusal and has its own case
   * below; every other case here is about versions, not about identity.
   */
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        identity: { repositoryId: 'owner/suite', project: 'suite' },
      },
      null,
      2,
    )}\n`,
  );
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'readiness@example.invalid');
  await git(root, 'config', 'user.name', 'Readiness');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'suite');
  await git(root, 'tag', '-a', `v${version}`, '-m', version);
  return root;
}

describe('release readiness', () => {
  test('refuses notes that the record of a release cannot hold, by one unit or by all of them', async () => {
    const root = await publishedSuite('1.2.3');
    const unit = (id: string) => ({
      id,
      kind: 'package',
      manifest: 'package.json',
      changelog: 'packages/sdk/CHANGELOG.md',
      tagPrefix: 'v',
      shippingPaths: ['packages'],
      targets: ['linux-x64'],
      members: [],
      zeroMajorBreaking: 'minor',
    });
    const refusalOf = async (units: number, characters: number) => {
      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({
          version: '1.2.4',
          releaseUnits: ['one', 'two'].slice(0, units).map(unit),
        }),
      );
      await writeFile(
        path.join(root, 'packages/sdk/CHANGELOG.md'),
        `# Changelog\n\n## 1.2.4 — 2026-08-21\n\nAdd the fresh release summary and changelog checks.\n\n### Added\n\n- ${'word '.repeat(characters / 5)}\n`,
      );
      const readiness = await inspectReleaseReadiness(root);
      expect(releaseReadinessFailed(readiness)).toBe(readiness.tooLongNotes !== null);
      return describeReleaseReadiness(readiness).join('\n');
    };
    expect(await refusalOf(1, 30_000)).toContain('unpublished and described');
    expect(await refusalOf(2, 30_000)).toContain('unpublished and described');
    expect(await refusalOf(1, 33_000)).toContain('takes 32768');
    expect(await refusalOf(2, 32_600)).toContain('for 2 release unit(s)');
  });

  test('accepts a version nobody has published yet', async () => {
    const root = await publishedSuite('1.2.3');
    await writeFile(path.join(root, 'package.json'), '{"version":"1.3.0"}\n');

    const readiness = await inspectReleaseReadiness(root);

    expect(readiness).toMatchObject({ version: '1.3.0', published: false });
    /* Bumped but silent: the version says nothing about itself yet. */
    expect(readiness.silentChangelogs).toEqual(['packages/sdk/CHANGELOG.md']);
    expect(releaseReadinessFailed(readiness)).toBe(true);
    expect(describeReleaseReadiness(readiness).join('\n')).toContain('half a bump');

    /*
     * A minor bump changes what a consumer meets, so the register owes a row —
     * which is a second refusal, reported beside the first rather than instead
     * of it. Satisfying both is what makes this version described.
     */
    await writeFile(
      path.join(root, 'packages/sdk/CONSUMER_BREAKING_CHANGES.md'),
      '# Consumer breaking changes\n\n## 1.2.3 → 1.3.0\n\n| what | text | do |\n',
    );
    await writeFile(
      path.join(root, 'packages/sdk/CHANGELOG.md'),
      '# Changelog\n\n## 1.3.0 — 2026-08-21\n\nAdd the fresh release summary and changelog checks.\n\n### Added\n\n- Record the release reason while it is fresh.\n',
    );
    const described = await inspectReleaseReadiness(root);
    expect(releaseReadinessFailed(described)).toBe(false);
    expect(describeReleaseReadiness(described)[0]).toContain('unpublished and described');

    /* Soft warnings (unlinked docs path / long bullet) are surfaced without failing readiness. */
    await writeFile(
      path.join(root, 'packages/sdk/CHANGELOG.md'),
      '# Changelog\n\n## 1.3.0 — 2026-08-21\n\nAdd the fresh release summary and changelog checks.\n\n### Added\n\n- Document `docs/architecture/release-library.md` and ADR 0042.\n',
    );
    const withWarnings = await inspectReleaseReadiness(root);
    expect(releaseReadinessFailed(withWarnings)).toBe(false);
    expect(withWarnings.publicChangelogWarnings).toHaveLength(1);
    const warningText = describeReleaseReadinessWarnings(withWarnings).join('\n');
    expect(warningText).toContain('unlinked-doc-path');
    expect(warningText).toContain('unlinked-adr-reference');

    /* Negative control: unpublished entry without leading summary paragraph is refused. */
    await writeFile(
      path.join(root, 'packages/sdk/CHANGELOG.md'),
      '# Changelog\n\n## 1.3.0 — 2026-08-21\n\n### Added\n\n- Bullet without summary paragraph.\n',
    );
    const missingSummary = await inspectReleaseReadiness(root);
    expect(releaseReadinessFailed(missingSummary)).toBe(true);
    expect(describeReleaseReadiness(missingSummary).join('\n')).toContain(
      'changelog-summary',
    );

    /* Negative control: unpublished entry with missing ### section or broken relative link is refused. */
    await writeFile(
      path.join(root, 'packages/sdk/CHANGELOG.md'),
      '# Changelog\n\n## 1.3.0 — 2026-08-21\n\nAdd the fresh release summary and changelog checks.\n\n### Added\n\n- See [missing](./DOES_NOT_EXIST.md).\n',
    );
    const brokenLink = await inspectReleaseReadiness(root);
    expect(releaseReadinessFailed(brokenLink)).toBe(true);
    expect(describeReleaseReadiness(brokenLink).join('\n')).toContain(
      'broken-relative-link',
    );
  });

  test('accepts shipping bytes that still equal their published tag', async () => {
    const root = await publishedSuite('1.2.3');

    const readiness = await inspectReleaseReadiness(root);

    expect(readiness).toMatchObject({ published: true, movedPaths: [] });
    expect(describeReleaseReadiness(readiness)[0]).toContain('equal v1.2.3');
  });

  /*
   * The case this gate exists for: finished work sitting under the version of
   * the release before it, which only a person reading package.json noticed.
   */
  test('refuses shipping bytes that moved past their published version', async () => {
    const root = await publishedSuite('1.2.3');
    await writeFile(
      path.join(root, 'packages/sdk/release/src/index.ts'),
      'export const a = 2;\n',
    );

    const readiness = await inspectReleaseReadiness(root);

    expect(readiness.movedPaths).toEqual(['packages/sdk/release/src/index.ts']);
    expect(describeReleaseReadiness(readiness).join('\n')).toContain(
      'Bump the lockstep version',
    );
  });

  test('refuses a change to the source of a release asset past its published version', async () => {
    const root = await publishedSuite('1.2.3');
    await writeFile(
      path.join(root, 'traffic-switch/main.go'),
      'package main // changed\n',
    );

    const readiness = await inspectReleaseReadiness(root);

    expect(readiness.movedPaths).toEqual(['traffic-switch/main.go']);
  });

  test('leaves repository machinery outside the shipping boundary', async () => {
    const root = await publishedSuite('1.2.3');
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await writeFile(path.join(root, 'scripts/tool.ts'), 'export const tool = 1;\n');
    await writeFile(path.join(root, 'README.md'), 'docs\n');

    const readiness = await inspectReleaseReadiness(root);

    expect(readiness.movedPaths).toEqual([]);
  });
});

/**
 * The register exists because every break must be loud, and it names the text a
 * consumer will read. Nothing made anyone write a row: it had been silent for
 * sixty-odd minor versions when the loudest break this package ever shipped went
 * in, and the row was added by hand because somebody happened to look.
 */
describe('a version that changes shape must say so where consumers look', () => {
  test('a patch is not a break', () => {
    expect(breaksConsumers('0.86.0', '0.86.1')).toBe(false);
  });

  test('a minor is', () => {
    expect(breaksConsumers('0.85.5', '0.86.0')).toBe(true);
  });

  test('and so is a major', () => {
    expect(breaksConsumers('0.86.1', '1.0.0')).toBe(true);
  });

  test('the register is read for the versions it actually speaks about', () => {
    const register = ['## 0.85.5 → 0.86.0', 'text', '## 0.21.1 → 0.22.0', 'text'].join(
      '\n',
    );

    expect(registeredVersions(register)).toEqual(['0.86.0', '0.22.0']);
  });

  /* The control: prose that mentions a version is not a row about it. */
  test('a mention is not a row', () => {
    const register = ['# Consumer breaking changes', 'See 0.86.0 for details.'].join(
      '\n',
    );

    expect(registeredVersions(register)).toEqual([]);
  });
});

describe('the paperwork a release carries', () => {
  test('refuses an entry split by a blank line and a lock that lags the manifests', async () => {
    const root = await publishedSuite('1.2.3');
    expect(releaseReadinessFailed(await inspectReleaseReadiness(root))).toBe(false);

    await writeFile(
      path.join(root, 'packages/sdk/CHANGELOG.md'),
      '# Changelog\n\n## 1.2.3 — 2026-08-21\n\n- one\n\n- two\n',
    );
    await writeFile(
      path.join(root, 'packages/sdk/package.json'),
      '{"name":"d","version":"1.2.3"}\n',
    );
    await writeFile(
      path.join(root, 'bun.lock'),
      '{\n  "workspaces": {\n    "packages/sdk": {\n      "name": "d",\n      "version": "1.2.2",\n    },\n  },\n}\n',
    );
    const readiness = await inspectReleaseReadiness(root);
    expect(releaseReadinessFailed(readiness)).toBe(true);
    const text = describeReleaseReadiness(readiness).join('\n');
    expect(text).toContain('changelog-one-list');
    expect(text).toContain('packages/sdk/CHANGELOG.md: blank line(s) at 6');
    expect(text).toContain('bump-regenerates-lockfile');
    expect(text).toContain('package.json 1.2.3, bun.lock 1.2.2');
  });

  test('refuses an entry that is not written in English, and only that entry', async () => {
    const root = await publishedSuite('1.2.3');
    await writeFile(
      path.join(root, 'packages/sdk/CHANGELOG.md'),
      `# Changelog\n\n## 1.2.3 — 2026-08-21\n\n- one\n- ${FIXED_READING}\n\n## 1.2.2 — 2026-08-20\n\n- ${OLD_ENTRY}\n`,
    );
    const readiness = await inspectReleaseReadiness(root);
    expect(releaseReadinessFailed(readiness)).toBe(true);
    const text = describeReleaseReadiness(readiness).join('\n');
    expect(text).toContain('changelog-english');
    expect(text).toContain('changelog entry carries Cyrillic text');
    expect(text).toContain('packages/sdk/CHANGELOG.md: line(s) 6');

    await writeFile(
      path.join(root, 'packages/sdk/CHANGELOG.md'),
      `# Changelog\n\n## 1.2.3 — 2026-08-21\n\n- one\n\n## 1.2.2 — 2026-08-20\n\n- ${OLD_ENTRY}\n`,
    );
    /* Older entries are history and are not judged; the moved bytes are another refusal. */
    expect(
      describeReleaseReadiness(await inspectReleaseReadiness(root)).join('\n'),
    ).not.toContain('changelog-english');
  });

  test('allows one summary paragraph plus one blank line before bullets, while refusing two paragraphs or split bullets', async () => {
    const root = await publishedSuite('1.2.3');
    await writeFile(
      path.join(root, 'packages/sdk/CHANGELOG.md'),
      '# Changelog\n\n## 1.2.3 — 2026-08-21\n\nShip a concise plain-text summary paragraph.\n\n- one\n- two\n',
    );
    expect((await inspectReleaseReadiness(root)).splitChangelogs).toEqual([]);

    await writeFile(
      path.join(root, 'packages/sdk/CHANGELOG.md'),
      '# Changelog\n\n## 1.2.3 — 2026-08-21\n\nFirst paragraph text.\n\nSecond paragraph text.\n\n- one\n',
    );
    expect(
      describeReleaseReadiness(await inspectReleaseReadiness(root)).join('\n'),
    ).toContain('changelog-one-list');
  });
});
