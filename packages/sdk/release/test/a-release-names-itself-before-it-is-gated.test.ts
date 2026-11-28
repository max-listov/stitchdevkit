import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { assertProductReleaseTreeReady } from '../src/product/product-release-preflight.ts';
import { PRODUCT_VERSION_SOURCE_TRAILER } from '../src/product/product-version-commit.ts';
import {
  prepareProductReleaseVersion,
  publishedDeliveryCommit,
} from '../src/product/product-version-preparation.ts';
import type { ReleaseUnit } from '../src/release/unit-contract.ts';
import { readReleasePublicSummary } from '../src/transports/release-public-summary.ts';

/** This file proves naming itself; which source a gate must have proved is proved by the naming-gate tests. */
const admitEverySource = async (_sources: readonly string[]) => {};

const tempRoot = temporaryRoots();

const calendarUnit: ReleaseUnit = {
  id: 'fixture-app',
  kind: 'application',
  manifest: 'package.json',
  tagPrefix: 'v',
  changelog: 'CHANGELOG.md',
  shippingPaths: ['src'],
  targets: ['fixture-app'],
  members: [],
  versionStrategy: { kind: 'calendar', timeZone: 'Asia/Novosibirsk' },
};
/* 2026-09-24 12:00 in Novosibirsk. */
const now = new Date('2026-09-24T05:00:00Z');

/** A repository at a published calendar version, with a bare `origin` beside it. */
async function repository(
  version = '2026.09.24.1',
): Promise<{ root: string; origin: string }> {
  const base = await tempRoot('release-naming-');
  const origin = path.join(base, 'origin.git');
  const root = path.join(base, 'work');
  await git(base, 'init', '--quiet', '--bare', origin);
  await git(base, 'init', '--quiet', '-b', 'main', root);
  await git(root, 'config', 'user.name', 'Fixture');
  await git(root, 'config', 'user.email', 'fixture@example.invalid');
  await git(root, 'remote', 'add', 'origin', origin);
  await Bun.write(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
  await writeFile(
    path.join(root, 'package.json'),
    `{\n  "name": "fixture-app",\n  "version": "${version}",\n  "release": { "kind": "patch", "audience": [], "migration": "" }\n}\n`,
  );
  await writeFile(
    path.join(root, 'CHANGELOG.md'),
    `# Changelog\n\n## ${version} — 2026-09-24\n\n- First delivery of the fixture.\n`,
  );
  await git(root, 'add', '.');
  await git(root, 'commit', '--quiet', '-m', 'initial');
  return { root, origin };
}

async function change(root: string, file: string, content: string, message: string) {
  await Bun.write(path.join(root, file), content);
  await git(root, 'add', file);
  await git(root, 'commit', '--quiet', '-m', message);
}

const prepare = (root: string) =>
  prepareProductReleaseVersion({
    repositoryRoot: root,
    branch: 'main',
    admitNaming: admitEverySource,
    unit: calendarUnit,
    now,
  });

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
    '# Changelog\n\n## Unreleased\n\n- Booking dates are easier to find.\n',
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
    '# Changelog\n\n## Unreleased\n\n- Card payments renew the invoice on their own,\n  without a second confirmation.\n- Booking dates are easier to find.\n',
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

test.each(['', '\u200bhidden', 'x'.repeat(513)])(
  'calendar naming rejects an invalid work subject instead of promoting its trailer: %p',
  async (subject) => {
    const { root } = await repository();
    await prepare(root);
    await Bun.write(path.join(root, 'src/index.ts'), 'export const value = 2;\n');
    /* Notes in prose name no leading item, so the subject is the only candidate and it is invalid. */
    await Bun.write(
      path.join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## Unreleased\n\nA delivery change.\n',
    );
    await git(root, 'add', 'src/index.ts', 'CHANGELOG.md');
    await git(root, 'commit', '--quiet', '--allow-empty-message', '-m', subject);
    const named = await prepare(root);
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
  test('new explicit compositions get distinct calendar identities even when application bytes match', async () => {
    const { root, origin } = await repository();
    await prepare(root);
    const source = await readFile(path.join(root, 'src/index.ts'));
    const web = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: calendarUnit,
      now,
      invocationComponents: ['web'],
    });
    const backend = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: calendarUnit,
      now,
      invocationComponents: ['backend'],
    });
    expect(web.version).toBe('2026.09.24.2');
    expect(backend.version).toBe('2026.09.24.3');
    expect(web.sha).not.toBe(backend.sha);
    expect(await readFile(path.join(root, 'src/index.ts'))).toEqual(source);
    expect(await git(origin, 'rev-parse', `${web.tag}^{commit}`)).toBe(web.sha);
    expect(await git(origin, 'rev-parse', `${backend.tag}^{commit}`)).toBe(backend.sha);
    const changelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('Publish selected components: backend.');
    expect(changelog.startsWith('# Changelog\n')).toBeTrue();
    expect(await prepare(root)).toMatchObject({ status: 'current', sha: backend.sha });
    expect(
      await prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        admitNaming: admitEverySource,
        unit: calendarUnit,
        now,
        invocationComponents: ['backend'],
        requirePrepared: true,
      }),
    ).toMatchObject({ status: 'current', sha: backend.sha, version: backend.version });
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(backend.sha);
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        admitNaming: admitEverySource,
        unit: calendarUnit,
        now,
        invocationComponents: ['web'],
        requirePrepared: true,
      }),
    ).rejects.toThrow('product-candidate-not-prepared');
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(backend.sha);
  });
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

  test('a captured grant refuses an unprepared tag or edited source without naming mutations', async () => {
    const { root } = await repository();
    await prepare(root);
    const unprepared = await git(root, 'rev-parse', 'HEAD');
    const request = {
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: calendarUnit,
      now,
      invocationComponents: ['backend', 'web'],
      requirePrepared: true,
    };
    await expect(prepareProductReleaseVersion(request)).rejects.toThrow(
      'product-candidate-not-prepared',
    );
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(unprepared);
    const prepared = await prepareProductReleaseVersion({
      ...request,
      requirePrepared: false,
    });
    expect(await prepareProductReleaseVersion(request)).toMatchObject({
      status: 'current',
      sha: prepared.sha,
    });
    expect(
      await prepareProductReleaseVersion({ ...request, invocationComponents: undefined }),
    ).toMatchObject({ status: 'current', sha: prepared.sha });
    await change(root, 'src/index.ts', 'export const value = 9;\n', 'feat: changed');
    const changed = await git(root, 'rev-parse', 'HEAD');
    await expect(prepareProductReleaseVersion(request)).rejects.toThrow(
      'product-candidate-not-prepared',
    );
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(changed);
    expect(await git(root, 'status', '--porcelain')).toBe('');
  });

  test('a changed delivery takes the next number, its Unreleased notes, a commit and a tag', async () => {
    const { root, origin } = await repository();
    await prepare(root);
    await Bun.write(
      path.join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## Unreleased\n\n- The value is two now.\n\n## 2026.09.24.1 — 2026-09-24\n\n- First delivery of the fixture.\n',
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
      '## 2026.09.24.2 — 2026-09-24\n\n- The value is two now.',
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
      '# Changelog\n\n## Unreleased\n\n- The value is two now.\n\n## 2026.09.24.1 — 2026-09-24\n\n- First delivery of the fixture.\n',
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

  test('a retry after a documentation commit publishes the missing tag on its admitted source', async () => {
    const { root, origin } = await repository();
    const named = await prepare(root);
    const tagRef = `refs/tags/${named.tag}`;
    const tagObject = await git(root, 'rev-parse', tagRef);
    await git(origin, 'update-ref', '-d', tagRef);
    await change(root, 'README.md', '# Fixture\n', 'docs: readme');
    const head = await git(root, 'rev-parse', 'HEAD');
    const options = { repositoryRoot: root, branch: 'main', unit: calendarUnit, now };

    // A local prepared tag can outlive its refused push while the branch keeps moving.
    await expect(
      prepareProductReleaseVersion({
        ...options,
        admitNaming: async () => {
          throw new Error('unproven fixture candidate');
        },
      }),
    ).rejects.toThrow('unproven fixture candidate');
    expect(await git(root, 'ls-remote', '--refs', 'origin', tagRef)).toBe('');
    const asked: string[][] = [];
    const retry = () =>
      prepareProductReleaseVersion({
        ...options,
        admitNaming: async (sources) => {
          asked.push([...sources]);
        },
      });
    expect(await retry()).toMatchObject({ status: 'unchanged', sha: named.sha });
    expect(asked).toEqual([[named.sha]]);
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(named.sha);
    expect(await git(origin, 'rev-parse', tagRef)).toBe(tagObject);

    await git(root, 'push', '--quiet', 'origin', 'main');
    await git(origin, 'update-ref', '-d', tagRef);
    expect(await retry()).toMatchObject({ status: 'unchanged', sha: named.sha });
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(head);
    expect(await git(origin, 'rev-parse', tagRef)).toBe(tagObject);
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

  test('a retry after a named version that never served is refused before the gate, naming that version and its notes', async () => {
    const { root, origin } = await repository();
    await prepare(root);
    const first = await git(root, 'rev-parse', 'HEAD');
    const notes =
      '# Changelog\n\n## Unreleased\n\n- The value is two now.\n\n## 2026.09.24.1 — 2026-09-24\n\n- First delivery of the fixture.\n';
    await change(root, 'CHANGELOG.md', notes, 'docs: notes');
    await change(root, 'src/index.ts', 'export const value = 2;\n', 'feat: two');
    const named = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: calendarUnit,
      now,
      invocationComponents: ['backend'],
    });
    expect(named).toMatchObject({ status: 'bumped', version: '2026.09.24.2' });
    /* Its release stopped before activation; the fix lands on top of the version commit. */
    await change(root, 'src/index.ts', 'export const value = 22;\n', 'fix: two');
    const head = await git(root, 'rev-parse', 'HEAD');
    const tags = await git(root, 'tag', '--list');
    const changelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    const asked: (readonly string[])[] = [];
    const retry = (serving: { known: true; sha: string | null } | { known: false }) =>
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: calendarUnit,
        now,
        invocationComponents: ['backend'],
        serving,
        admitNaming: async (sources) => {
          asked.push(sources);
        },
      });
    const refusal = await retry({ known: true, sha: first }).then(
      () => '',
      (error: Error) => error.message,
    );
    const [line, then, located, ...quoted] = refusal.split('\n');
    expect(line).toBe(
      `product-notes-missing-or-ambiguous: 2026.09.24.3 — "## Unreleased" has no notes for the delivery changed since 2026.09.24.2 (v2026.09.24.2 ${named.sha.slice(0, 12)}); nothing was written. If 2026.09.24.2 never served, move its notes under "## Unreleased"; otherwise describe this release there.`,
    );
    expect(then).toStartWith(
      `This deployment serves ${first.slice(0, 12)}, which does not contain 2026.09.24.2. Components without notes: backend.`,
    );
    expect(located).toBe('Notes of 2026.09.24.2 (CHANGELOG.md lines 3–5):');
    expect(quoted).toEqual(['- The value is two now.']);
    /* A deployment that serves the named version is told to keep its notes. */
    await expect(retry({ known: true, sha: named.sha })).rejects.toThrow(
      `This deployment serves ${named.sha.slice(0, 12)}, which contains 2026.09.24.2: keep its notes.`,
    );
    /* What naming cannot read about the deployment is said as such. */
    await expect(retry({ known: true, sha: null })).rejects.toThrow(
      'This deployment serves no release yet.',
    );
    await expect(retry({ known: false })).rejects.toThrow(
      'Whether a deployment serves 2026.09.24.2 was not read.',
    );
    await expect(retry({ known: true, sha: 'e'.repeat(40) })).rejects.toThrow(
      'Whether a deployment serves 2026.09.24.2 was not read.',
    );
    /* Nothing was written and the gate was not asked: new notes are a new commit and a new gate. */
    expect(asked).toEqual([]);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(root, 'tag', '--list')).toBe(tags);
    expect(await git(root, 'status', '--porcelain')).toBe('');
    expect(await readFile(path.join(root, 'CHANGELOG.md'), 'utf8')).toBe(changelog);
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(named.sha);
    /* The check a gate runs says the same before a gate is spent. */
    await expect(
      assertProductReleaseTreeReady({ root, unit: calendarUnit }),
    ).rejects.toThrow(
      'product-notes-missing-or-ambiguous: the version after 2026.09.24.2 — "## Unreleased" has no notes for the delivery changed since 2026.09.24.2',
    );

    /* The control: its notes carried under Unreleased, the check passes and the retry is named with them. */
    await change(root, 'CHANGELOG.md', notes, 'docs: carry the notes of 2026.09.24.2');
    expect(await assertProductReleaseTreeReady({ root, unit: calendarUnit })).toEqual({
      version: '2026.09.24.2',
      notes: 'unreleased',
    });
    const carried = await retry({ known: true, sha: first });
    expect(carried).toMatchObject({ status: 'bumped', version: '2026.09.24.3' });
    const written = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    expect(written).toContain('## 2026.09.24.3 — 2026-09-24\n\n- The value is two now.');
    expect(written).not.toContain('Publish selected components');
    expect(asked).toHaveLength(1);
  });

  test('a commit beside the delivery keeps a named number for the same composition; another composition names itself', async () => {
    const { root } = await repository();
    await prepare(root);
    const backend = {
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: calendarUnit,
      now,
      invocationComponents: ['backend'],
    };
    const named = await prepareProductReleaseVersion(backend);
    expect(named).toMatchObject({ status: 'bumped', version: '2026.09.24.2' });
    await change(root, 'docs/task.md', '# A task file\n', 'docs: task');
    const tags = await git(root, 'tag', '--list');
    expect(await prepareProductReleaseVersion(backend)).toMatchObject({
      status: 'unchanged',
      version: '2026.09.24.2',
      sha: named.sha,
    });
    /* A grant captured for the named commit stays valid. */
    expect(
      await prepareProductReleaseVersion({ ...backend, requirePrepared: true }),
    ).toMatchObject({ status: 'unchanged', sha: named.sha });
    expect(await git(root, 'tag', '--list')).toBe(tags);
    const web = await prepareProductReleaseVersion({
      ...backend,
      invocationComponents: ['web'],
    });
    expect(web).toMatchObject({ status: 'bumped', version: '2026.09.24.3' });
    expect(await readFile(path.join(root, 'CHANGELOG.md'), 'utf8')).toContain(
      '## 2026.09.24.3 — 2026-09-24\n\nPublish selected components: web.',
    );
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

  test('naming admits the source it names before it writes, and nothing when it writes nothing', async () => {
    const { root } = await repository();
    const initial = await git(root, 'rev-parse', 'HEAD');
    const asked: (readonly string[])[] = [];
    const recording = {
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      admitNaming: async (sources: readonly string[]) => {
        asked.push(sources);
      },
    };
    expect(await prepareProductReleaseVersion(recording)).toMatchObject({
      status: 'tagged',
    });
    expect(await prepareProductReleaseVersion(recording)).toMatchObject({
      status: 'current',
    });
    expect(asked).toEqual([[initial]]);
    /* A version commit named again with another composition is admitted by itself or the source it stands on. */
    const web = await prepareProductReleaseVersion({
      ...recording,
      invocationComponents: ['web'],
    });
    await prepareProductReleaseVersion({
      ...recording,
      invocationComponents: ['backend'],
    });
    expect(await git(root, 'rev-parse', `${web.sha}^1`)).toBe(initial);
    expect(asked).toEqual([[initial], [initial], [web.sha, initial]]);

    await change(root, 'src/index.ts', 'export const value = 5;\n', 'feat: five');
    await change(
      root,
      'CHANGELOG.md',
      '# Changelog\n\n## Unreleased\n\n- A delivery change.\n',
      'docs: notes',
    );
    const head = await git(root, 'rev-parse', 'HEAD');
    const tags = await git(root, 'tag', '--list');
    await expect(
      prepareProductReleaseVersion({
        ...recording,
        admitNaming: async () => {
          throw new Error('fixture-gate-unproven');
        },
      }),
    ).rejects.toThrow('fixture-gate-unproven');
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(root, 'tag', '--list')).toBe(tags);
    expect(await git(root, 'status', '--porcelain')).toBe('');
  });

  test('a refused admission leaves an untagged version untagged', async () => {
    const { root, origin } = await repository();
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: calendarUnit,
        now,
        admitNaming: async () => {
          throw new Error('fixture-gate-unproven');
        },
      }),
    ).rejects.toThrow('fixture-gate-unproven');
    expect(await git(root, 'tag', '--list')).toBe('');
    expect(await git(origin, 'tag', '--list')).toBe('');
  });

  test('a release is named only on its branch', async () => {
    const { root } = await repository();
    await git(root, 'checkout', '--quiet', '-b', 'side');

    await expect(prepare(root)).rejects.toThrow('product-version-wrong-branch');
  });
});
