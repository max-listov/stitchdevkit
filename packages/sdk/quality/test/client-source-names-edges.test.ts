import { describe, expect, test } from 'bun:test';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  derivePrivateSourceNames,
  findPairedSourceCheckout,
  inspectClientSourceNames,
} from '../src/client-source-names.ts';
import {
  findPrivateNameHitsInText,
  type PrivateNameReferenceSet,
} from '../src/private-name-matching.ts';

const tempRoot = temporaryRoots();

const SYSTEM_SERVICE_PREFIXES: readonly string[] = [
  'srv',
  'var',
  'opt',
  'etc',
  'usr',
  'run',
  'tmp',
];

async function initGit(root: string, remoteUrl: string): Promise<void> {
  await requireProcess(['git', 'init', '-q'], root);
  await requireProcess(['git', 'config', 'user.email', 'test@example.com'], root);
  await requireProcess(['git', 'config', 'user.name', 'Test'], root);
  await requireProcess(['git', 'remote', 'add', 'origin', remoteUrl], root);
}

async function writePrivatePassport(
  privateRoot: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await writeFile(
    path.join(privateRoot, '.passport.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        identity: {
          repositoryId: 'acme/acme-app-dev',
          project: 'acme-app',
          policy: 'own-private',
        },
        source: {
          repositoryId: 'acme/acme-app',
          policy: 'client-source',
          documentationRoot: 'docs',
        },
        ...extra,
      },
      null,
      2,
    ),
  );
}

describe('client-source-names edge cases', () => {
  test('accepts a forked client checkout whose git origin matches identity.originRepositoryId and rejects mismatched origins', async () => {
    const workspace = await tempRoot('client-source-names-fork-');
    const privateRoot = path.join(workspace, 'acme-app-dev');
    const forkClientRoot = path.join(workspace, 'acme-app');
    await mkdir(path.join(privateRoot, 'docs/backlog/inbox'), { recursive: true });
    await mkdir(path.join(forkClientRoot, 'src'), { recursive: true });

    await writePrivatePassport(privateRoot);
    await writeFile(
      path.join(privateRoot, 'docs/backlog/inbox/2026-12-04-fork-check.md'),
      '---\ntitle: Fork check\nstatus: inbox\n---\n',
    );
    await initGit(privateRoot, 'https://github.com/acme/acme-app-dev.git');
    await requireProcess(['git', 'add', '-A'], privateRoot);

    await writeFile(
      path.join(forkClientRoot, '.passport.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'acme/acme-app',
            originRepositoryId: 'mirror-org/acme-app',
            project: 'acme-app',
          },
          layout: { backlogRoots: [] },
        },
        null,
        2,
      ),
    );
    await writeFile(path.join(forkClientRoot, 'src/index.ts'), 'export const ok = 1;\n');
    await initGit(forkClientRoot, 'https://github.com/mirror-org/acme-app.git');
    await requireProcess(['git', 'add', '-A'], forkClientRoot);

    const expectedForkPath = await realpath(forkClientRoot);
    expect(
      await findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
      }),
    ).toBe(expectedForkPath);
    expect(
      await findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
        sourceRoot: forkClientRoot,
      }),
    ).toBe(expectedForkPath);

    const report = await inspectClientSourceNames({ privateRoot });
    expect(report.status).toBe('clean');
    expect(report.checkedFiles).toBe(2);

    /* Negative control: fork passport declares originRepositoryId, but single git origin points elsewhere. */
    const wrongForkOrigin = path.join(workspace, 'wrong-fork-origin');
    await mkdir(wrongForkOrigin, { recursive: true });
    await writeFile(
      path.join(wrongForkOrigin, '.passport.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'acme/acme-app',
            originRepositoryId: 'mirror-org/acme-app',
            project: 'acme-app',
          },
          layout: { backlogRoots: [] },
        },
        null,
        2,
      ),
    );
    await initGit(wrongForkOrigin, 'https://github.com/other-org/acme-app.git');
    await expect(
      findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
        sourceRoot: wrongForkOrigin,
      }),
    ).rejects.toThrow(
      '.passport.json identity.originRepositoryId is mirror-org/acme-app, while .git remote.origin.url is other-org/acme-app; the two identity sources disagree',
    );

    /* Negative control: git origin points at upstream repositoryId instead of declared originRepositoryId. */
    const upstreamOriginFork = path.join(workspace, 'upstream-origin-fork');
    await mkdir(upstreamOriginFork, { recursive: true });
    await writeFile(
      path.join(upstreamOriginFork, '.passport.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'acme/acme-app',
            originRepositoryId: 'mirror-org/acme-app',
            project: 'acme-app',
          },
          layout: { backlogRoots: [] },
        },
        null,
        2,
      ),
    );
    await initGit(upstreamOriginFork, 'https://github.com/acme/acme-app.git');
    await expect(
      findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
        sourceRoot: upstreamOriginFork,
      }),
    ).rejects.toThrow(
      '.passport.json identity.originRepositoryId is mirror-org/acme-app, while .git remote.origin.url is acme/acme-app; the two identity sources disagree',
    );

    /* Negative control: multi-URL origin (unverified by readPassport as origin-ambiguous) still fails client-source-identity-mismatch when none matches originRepositoryId. */
    const multiOriginFork = path.join(workspace, 'multi-origin-fork');
    await mkdir(multiOriginFork, { recursive: true });
    await writeFile(
      path.join(multiOriginFork, '.passport.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'acme/acme-app',
            originRepositoryId: 'mirror-org/acme-app',
            project: 'acme-app',
          },
          layout: { backlogRoots: [] },
        },
        null,
        2,
      ),
    );
    await initGit(multiOriginFork, 'https://github.com/acme/acme-app.git');
    await requireProcess(
      [
        'git',
        'remote',
        'set-url',
        '--add',
        'origin',
        'https://github.com/other-org/acme-app.git',
      ],
      multiOriginFork,
    );
    await expect(
      findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
        sourceRoot: multiOriginFork,
      }),
    ).rejects.toThrow(
      `client-source-identity-mismatch: source checkout ${await realpath(multiOriginFork)} origin (acme/acme-app, other-org/acme-app) does not match mirror-org/acme-app`,
    );
  });

  test('derives and detects dated documents and top-level paths from separate non-overlapping documentationRoots and backlogRoots', async () => {
    const workspace = await tempRoot('client-source-names-roots-');
    const privateRoot = path.join(workspace, 'acme-app-dev');
    const clientRoot = path.join(workspace, 'acme-app');

    await mkdir(path.join(privateRoot, 'knowledge/research'), { recursive: true });
    await mkdir(path.join(privateRoot, 'work-items/inbox'), { recursive: true });
    await mkdir(path.join(clientRoot, 'src'), { recursive: true });

    await writePrivatePassport(privateRoot, {
      layout: {
        documentationRoots: ['knowledge'],
        backlogRoots: ['work-items'],
      },
    });
    await writeFile(
      path.join(privateRoot, 'knowledge/research/2026-12-01-architecture-brief.md'),
      '# Architecture Brief\n',
    );
    await writeFile(
      path.join(privateRoot, 'work-items/inbox/2026-12-02-rollout-ticket.md'),
      '---\ntitle: Rollout ticket\nstatus: inbox\n---\n',
    );
    await initGit(privateRoot, 'https://github.com/acme/acme-app-dev.git');
    await requireProcess(['git', 'add', '-A'], privateRoot);

    await writeFile(
      path.join(clientRoot, '.passport.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'acme/acme-app',
            project: 'acme-app',
          },
          layout: { backlogRoots: [] },
        },
        null,
        2,
      ),
    );
    await writeFile(
      path.join(clientRoot, 'src/clean.ts'),
      [
        'export const unrelatedDoc = "2026-12-03-unrelated.md";',
        'export const unrelatedPath = "acme-app-dev/nonexistent";',
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(clientRoot, 'src/leaks.ts'),
      [
        'export const docLeak = "see 2026-12-01-architecture-brief.md";',
        'export const backlogLeak = "see 2026-12-02-rollout-ticket.md";',
        'export const docPathLeak = "../acme-app-dev/knowledge/research";',
        'export const backlogPathLeak = "acme-app-dev/work-items/inbox";',
        '',
      ].join('\n'),
    );
    await initGit(clientRoot, 'https://github.com/acme/acme-app.git');
    await requireProcess(['git', 'add', '-A'], clientRoot);

    const derived = await derivePrivateSourceNames({ privateRoot });
    expect(derived.topLevelEntries).toContain('knowledge');
    expect(derived.topLevelEntries).toContain('work-items');
    expect(derived.datedDocuments).toEqual([
      '2026-12-01-architecture-brief.md',
      '2026-12-02-rollout-ticket.md',
    ]);

    const cleanReport = await inspectClientSourceNames({
      privateRoot,
      paths: ['src/clean.ts'],
    });
    expect(cleanReport.status).toBe('clean');
    expect(cleanReport.findings).toEqual([]);

    const leakReport = await inspectClientSourceNames({
      privateRoot,
      paths: ['src/leaks.ts'],
    });
    expect(leakReport.status).toBe('violations');
    expect(leakReport.derivedCounts.datedDocuments).toBe(2);
    expect(leakReport.findings).toEqual([
      {
        file: 'src/leaks.ts',
        line: 1,
        kind: 'document-name',
        match: '2026-12-01-architecture-brief.md',
      },
      {
        file: 'src/leaks.ts',
        line: 2,
        kind: 'document-name',
        match: '2026-12-02-rollout-ticket.md',
      },
      {
        file: 'src/leaks.ts',
        line: 3,
        kind: 'repo-path',
        match: 'acme-app-dev/knowledge',
      },
      {
        file: 'src/leaks.ts',
        line: 4,
        kind: 'repo-path',
        match: 'acme-app-dev/work-items',
      },
    ]);
  });

  describe('SYSTEM_SERVICE_PREFIX tolerance', () => {
    const referenceSet: PrivateNameReferenceSet = {
      privateKeys: ['acme/acme-app-dev'],
      repoName: 'acme-app-dev',
      topLevelEntries: ['data', 'docs'],
      datedDocuments: [],
    };

    test.each(SYSTEM_SERVICE_PREFIXES)(
      'tolerates /%s/<repo>/<top> while still failing non-prefixed private references',
      (prefix) => {
        const tolerated = [
          `/${prefix}/acme-app-dev/data`,
          `const runtimeDir = "/${prefix}/acme-app-dev/data";`,
          `const configPath = '/${prefix}/acme-app-dev/docs/service.json';`,
          '',
        ].join('\n');
        expect(
          findPrivateNameHitsInText('src/service.ts', tolerated, referenceSet),
        ).toEqual([]);

        const leaked = [
          `const allowed = "/${prefix}/acme-app-dev/data";`,
          'const bare = "acme-app-dev/data";',
          'const relative = "../acme-app-dev/docs";',
          `const nestedNonSystem = "/workspace/${prefix}/acme-app-dev/data";`,
          '',
        ].join('\n');
        expect(findPrivateNameHitsInText('src/service.ts', leaked, referenceSet)).toEqual(
          [
            {
              file: 'src/service.ts',
              line: 2,
              kind: 'repo-path',
              match: 'acme-app-dev/data',
            },
            {
              file: 'src/service.ts',
              line: 3,
              kind: 'repo-path',
              match: 'acme-app-dev/docs',
            },
            {
              file: 'src/service.ts',
              line: 4,
              kind: 'repo-path',
              match: 'acme-app-dev/data',
            },
          ],
        );
      },
    );

    test('end-to-end inspection accepts all system service prefixes and catches non-prefixed paths', async () => {
      const workspace = await tempRoot('client-source-names-sys-prefix-');
      const privateRoot = path.join(workspace, 'acme-app-dev');
      const clientRoot = path.join(workspace, 'acme-app');
      await mkdir(path.join(privateRoot, 'data'), { recursive: true });
      await mkdir(path.join(clientRoot, 'src'), { recursive: true });

      await writePrivatePassport(privateRoot);
      await writeFile(path.join(privateRoot, 'data/state.txt'), 'state\n');
      await initGit(privateRoot, 'https://github.com/acme/acme-app-dev.git');
      await requireProcess(['git', 'add', '-A'], privateRoot);

      await writeFile(
        path.join(clientRoot, 'src/system-paths.ts'),
        `${SYSTEM_SERVICE_PREFIXES.map(
          (prefix) => `export const dir_${prefix} = "/${prefix}/acme-app-dev/data";`,
        ).join('\n')}\n`,
      );
      await writeFile(
        path.join(clientRoot, 'src/bare-leak.ts'),
        'export const leaked = "acme-app-dev/data";\n',
      );
      await initGit(clientRoot, 'https://github.com/acme/acme-app.git');
      await requireProcess(['git', 'add', '-A'], clientRoot);

      const cleanReport = await inspectClientSourceNames({
        privateRoot,
        paths: ['src/system-paths.ts'],
      });
      expect(cleanReport.status).toBe('clean');
      expect(cleanReport.findings).toEqual([]);

      const leakReport = await inspectClientSourceNames({
        privateRoot,
        paths: ['src/bare-leak.ts'],
      });
      expect(leakReport.status).toBe('violations');
      expect(leakReport.findings).toEqual([
        {
          file: 'src/bare-leak.ts',
          line: 1,
          kind: 'repo-path',
          match: 'acme-app-dev/data',
        },
      ]);
    });
  });
});
