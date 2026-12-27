import { describe, expect, test } from 'bun:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { PRODUCT_VERSION_SOURCE_TRAILER } from '../src/product/product-version-commit.ts';
import {
  prepareProductReleaseVersion,
  publishedDeliveryCommit,
} from '../src/product/product-version-preparation.ts';
import type { ReleaseUnit } from '../src/release/unit-contract.ts';
import { readReleasePublicSummary } from '../src/transports/release-public-summary.ts';
import {
  admitEverySource,
  calendarUnit,
  change,
  createNamingRepository,
  now,
  prepare,
} from './release-naming-test-helpers.ts';

const tempRoot = temporaryRoots();
const repository = (version?: string) => createNamingRepository(tempRoot, version);

test('calendar naming keeps the committed public subject on the exact final source', async () => {
  const { root } = await repository();
  await prepare(root);
  await change(
    root,
    'src/index.ts',
    'export const value = 2;\n',
    'Booking dates are easier to find\n\nPRIVATE BODY CONTROL',
  );
  await change(
    root,
    'CHANGELOG.md',
    '# Changelog\n\n## Unreleased\n\nBooking dates are easier to find.\n\n- Booking dates are easier to find.\n',
    'Booking dates are easier to find',
  );
  const work = await git(root, 'rev-parse', 'HEAD');
  const named = await prepare(root);
  expect(named.sha).not.toBe(work);
  const config = {
    projectRoot: root,
    releaseTransition: {
      stateDirectory: 'runtime/transitions',
      publicSummary: 'commit-subject',
    },
  } satisfies Parameters<typeof readReleasePublicSummary>[0]['config'];
  const summary = await readReleasePublicSummary({ config, sha: named.sha });
  expect(summary).toEqual({
    status: 'available',
    text: 'Booking dates are easier to find',
    source: { kind: 'commit-subject', sha: named.sha },
  });
  expect(JSON.stringify(summary)).not.toContain('PRIVATE BODY CONTROL');
  expect(await prepare(root)).toMatchObject({ sha: named.sha, status: 'current' });
  const composition = await prepareProductReleaseVersion({
    repositoryRoot: root,
    branch: 'main',
    admitNaming: admitEverySource,
    unit: calendarUnit,
    now,
    invocationComponents: ['web'],
  });
  expect(composition.sha).not.toBe(named.sha);
  expect(await readReleasePublicSummary({ config, sha: composition.sha })).toEqual({
    status: 'unavailable',
    reason: 'synthetic-source',
  });
});

test('the version commit says the leading note, not the gate fix committed last', async () => {
  const { root } = await repository();
  await prepare(root);
  await change(
    root,
    'CHANGELOG.md',
    '# Changelog\n\n## Unreleased\n\nCard payments renew the invoice on their own, without a second confirmation.\n\n- Card payments renew the invoice on their own,\n  without a second confirmation.\n- Booking dates are easier to find.\n',
    'Card payments renew the invoice on their own',
  );
  await change(root, 'src/index.ts', 'export const value = 3;\n', 'docs: fix typo');
  const named = await prepare(root);
  expect(await git(root, 'log', '-1', '--format=%s', named.sha)).toBe(
    'Card payments renew the invoice on their own, without a second confirmation',
  );
  expect(
    await git(
      root,
      'log',
      '-1',
      `--format=%(trailers:key=${PRODUCT_VERSION_SOURCE_TRAILER},valueonly)`,
      named.sha,
    ),
  ).toBe(await git(root, 'rev-parse', `${named.sha}^`));
});

test('the version commit names its source only when it holds the version and its notes and nothing else', async () => {
  const { root } = await repository();
  await prepare(root);
  const notes = (text: string) =>
    `# Changelog\n\n## Unreleased\n\n${text}\n\n- ${text}\n`;
  const delivered = async (value: number) => {
    await change(root, 'src/index.ts', `export const value = ${value};\n`, 'feat: value');
    await change(root, 'CHANGELOG.md', notes(`The value is ${value}.`), 'docs: notes');
    return await git(root, 'rev-parse', 'HEAD');
  };
  const source = await delivered(2);
  expect(await prepare(root)).toMatchObject({ status: 'bumped', namedSource: source });

  /* A hook may write more into that commit: another file, or another field of the manifest with the version. */
  const hooks = [
    ['src/index.ts', 'echo "// by the hook" >>src/index.ts'],
    [
      'package.json',
      `sed 's/^{/{ "description": "by the hook",/' package.json >.new && mv .new package.json`,
    ],
  ] as const;
  for (const [index, [file, writes]] of hooks.entries()) {
    await rm(path.join(root, '.git/hooks/pre-commit'), { force: true });
    await delivered(3 + index);
    await writeFileExactMode(
      path.join(root, '.git/hooks/pre-commit'),
      `#!/bin/sh\n${writes}\ngit add ${file}\n`,
      { mode: 0o755 },
    );
    const named = await prepare(root);
    expect(named.status, file).toBe('bumped');
    expect(await git(root, 'show', `${named.sha}:${file}`)).toContain('by the hook');
    expect(named, file).not.toHaveProperty('namedSource');
  }
});

test('historical naming source and a forged source trailer never become public work', async () => {
  const { root } = await repository();
  const config = {
    projectRoot: root,
    releaseTransition: {
      stateDirectory: 'runtime/transitions',
      publicSummary: 'commit-subject',
    },
  } satisfies Parameters<typeof readReleasePublicSummary>[0]['config'];
  await git(
    root,
    'commit',
    '--allow-empty',
    '-m',
    'chore(release): version fixture-app 2026.09.24.1',
  );
  expect(
    await readReleasePublicSummary({ config, sha: await git(root, 'rev-parse', 'HEAD') }),
  ).toEqual({ status: 'unavailable', reason: 'synthetic-source' });
  await prepare(root);
  const composition = await prepareProductReleaseVersion({
    repositoryRoot: root,
    branch: 'main',
    admitNaming: admitEverySource,
    unit: calendarUnit,
    now,
    invocationComponents: ['web'],
  });
  expect(await readReleasePublicSummary({ config, sha: composition.sha })).toEqual({
    status: 'unavailable',
    reason: 'synthetic-source',
  });
  await git(
    root,
    'commit',
    '--allow-empty',
    '-m',
    'A public-looking subject',
    '-m',
    `${PRODUCT_VERSION_SOURCE_TRAILER}: ${'f'.repeat(40)}`,
  );
  expect(
    await readReleasePublicSummary({ config, sha: await git(root, 'rev-parse', 'HEAD') }),
  ).toEqual({ status: 'unavailable', reason: 'invalid-source' });
});

test('the version commit prefers the plain-text changelog summary over the first bullet', async () => {
  const { root } = await repository();
  await prepare(root);
  await change(
    root,
    'CHANGELOG.md',
    '# Changelog\n\n## Unreleased\n\nAutomatic invoice renewal without a second checkout prompt.\n\n- Update webhook handler for recurring card payments.\n',
    'feat: billing',
  );
  await change(root, 'src/index.ts', 'export const value = 3;\n', 'docs: fix typo');
  const named = await prepare(root);
  expect(await git(root, 'log', '-1', '--format=%s', named.sha)).toBe(
    'Automatic invoice renewal without a second checkout prompt',
  );
});

test.each(['', '\u200bhidden', 'x'.repeat(513)])(
  'calendar naming rejects an invalid work subject instead of promoting its trailer: %p',
  async (subject) => {
    const { root } = await repository();
    await prepare(root);
    await Bun.write(path.join(root, 'src/index.ts'), 'export const value = 2;\n');
    /* Notes under a subheading carry neither a leading summary nor a leading bullet, so the subject is the only candidate and it is invalid. */
    await Bun.write(
      path.join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## Unreleased\n\n### Notes\n\nA delivery change.\n',
    );
    await git(root, 'add', 'src/index.ts', 'CHANGELOG.md');
    await git(root, 'commit', '--quiet', '--allow-empty-message', '-m', subject);
    const named = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: { ...calendarUnit, summaryPolicy: 'optional' },
      now,
    });
    expect(await git(root, 'show', '--no-patch', '--format=%s', named.sha)).toBe(
      'chore(release): version fixture-app 2026.09.24.2',
    );
    expect(
      await readReleasePublicSummary({
        config: {
          projectRoot: root,
          releaseTransition: {
            stateDirectory: 'runtime/transitions',
            publicSummary: 'commit-subject',
          },
        },
        sha: named.sha,
      }),
    ).toEqual({ status: 'unavailable', reason: 'synthetic-source' });
  },
);

describe('a release names itself before it is gated', () => {
  test('an untagged version is tagged on the commit and the tag reaches origin', async () => {
    const { root, origin } = await repository();
    const head = await git(root, 'rev-parse', 'HEAD');

    expect(await prepare(root)).toMatchObject({
      status: 'tagged',
      tag: 'v2026.09.24.1',
      sha: head,
    });
    expect(await git(root, 'rev-parse', 'v2026.09.24.1^{commit}')).toBe(head);
    expect(await git(origin, 'rev-parse', 'v2026.09.24.1^{commit}')).toBe(head);
    /* A retry of the same commit changes nothing. */
    expect(await prepare(root)).toMatchObject({
      status: 'current',
      version: '2026.09.24.1',
    });
  });

  test('a changed delivery takes the next number, its Unreleased notes, a commit and a tag', async () => {
    const { root, origin } = await repository();
    await prepare(root);
    await Bun.write(
      path.join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## Unreleased\n\nThe value is two now.\n\n- The value is two now.\n\n## 2026.09.24.1 — 2026-09-24\n\nFirst delivery of the fixture.\n\n- First delivery of the fixture.\n',
    );
    await git(root, 'add', 'CHANGELOG.md');
    await change(root, 'src/index.ts', 'export const value = 2;\n', 'feat: two');

    const naming = await prepare(root);
    expect(naming).toMatchObject({
      status: 'bumped',
      version: '2026.09.24.2',
      tag: 'v2026.09.24.2',
      previousVersion: '2026.09.24.1',
    });
    const head = await git(root, 'rev-parse', 'HEAD');
    expect(naming.sha).toBe(head);
    /* The version commit says the leading note it fixes to the version, not the source subject. */
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('The value is two now');
    expect(
      JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version,
    ).toBe('2026.09.24.2');
    expect(await readFile(path.join(root, 'CHANGELOG.md'), 'utf8')).toContain(
      '## 2026.09.24.2 — 2026-09-24\n\nThe value is two now.\n\n- The value is two now.',
    );
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(head);
    expect(await git(origin, 'rev-parse', 'v2026.09.24.2^{commit}')).toBe(head);
    /* The bumped commit is current on the next attempt: a retry keeps its number. */
    expect(await prepare(root)).toMatchObject({
      status: 'current',
      version: '2026.09.24.2',
    });
  });

  test("the version commit is authored with the identity the operator's git configuration gives", async () => {
    const { root } = await repository();
    await prepare(root);
    await git(root, 'config', '--unset', 'user.name');
    await git(root, 'config', '--unset', 'user.email');
    const identityFile = path.join(path.dirname(root), 'operator.gitconfig');
    await writeFile(
      identityFile,
      '[user]\n\tname = Operator\n\temail = operator@example.invalid\n',
    );
    await Bun.write(
      path.join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## Unreleased\n\nThe value is two now.\n\n- The value is two now.\n\n## 2026.09.24.1 — 2026-09-24\n\nFirst delivery of the fixture.\n\n- First delivery of the fixture.\n',
    );
    await git(
      root,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'add',
      'CHANGELOG.md',
    );
    await Bun.write(path.join(root, 'src/index.ts'), 'export const value = 2;\n');
    await git(root, 'add', 'src/index.ts');
    await git(
      root,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'feat: two',
    );
    const before = Bun.env.GIT_CONFIG_GLOBAL;
    Bun.env.GIT_CONFIG_GLOBAL = identityFile;
    try {
      expect(await prepare(root)).toMatchObject({ status: 'bumped' });
    } finally {
      if (before === undefined) delete Bun.env.GIT_CONFIG_GLOBAL;
      else Bun.env.GIT_CONFIG_GLOBAL = before;
    }
    expect(await git(root, 'log', '-1', '--format=%an <%ae>')).toBe(
      'Operator <operator@example.invalid>',
    );
  });

  test('a change outside the delivery keeps the published number and deploys the tagged commit', async () => {
    const { root } = await repository();
    await prepare(root);
    const published = await git(root, 'rev-parse', 'HEAD');
    await change(root, 'README.md', '# Fixture\n', 'docs: readme');
    const head = await git(root, 'rev-parse', 'HEAD');

    expect(await prepare(root)).toMatchObject({
      status: 'unchanged',
      version: '2026.09.24.1',
      sha: published,
    });
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('docs: readme');
    expect(
      await publishedDeliveryCommit({ repositoryRoot: root, unit: calendarUnit, head }),
    ).toBe(published);

    await change(root, 'src/index.ts', 'export const value = 2;\n', 'feat: value');
    const changed = await git(root, 'rev-parse', 'HEAD');
    expect(
      await publishedDeliveryCommit({
        repositoryRoot: root,
        unit: calendarUnit,
        head: changed,
      }),
    ).toBe(changed);
  });

  test('a changed delivery without Unreleased notes is refused before anything is written', async () => {
    const { root } = await repository();
    await prepare(root);
    await change(root, 'src/index.ts', 'export const value = 3;\n', 'feat: three');
    const head = await git(root, 'rev-parse', 'HEAD');

    await expect(prepare(root)).rejects.toThrow(
      'product-notes-missing-or-ambiguous: 2026.09.24.2 — "## Unreleased" has no notes for the delivery changed since 2026.09.24.1',
    );
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(root, 'status', '--porcelain')).toBe('');
  });

  test('a semantic unit is not renumbered by a machine', async () => {
    const { root } = await repository('1.0.0');
    const unit: ReleaseUnit = {
      ...calendarUnit,
      versionStrategy: undefined,
      zeroMajorBreaking: 'minor',
    };
    await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit,
      now,
    });
    await change(root, 'src/index.ts', 'export const value = 4;\n', 'feat: four');

    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        admitNaming: admitEverySource,
        unit,
        now,
      }),
    ).rejects.toThrow('product-version-not-bumped');
  });

  test('a release is named only on its branch', async () => {
    const { root } = await repository();
    await git(root, 'checkout', '--quiet', '-b', 'side');

    await expect(prepare(root)).rejects.toThrow('product-version-wrong-branch');
  });
});
