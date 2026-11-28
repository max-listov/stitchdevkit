import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findStaleVersionReferences } from 'stitchdevkit';
import {
  createStaleVersionReferenceFinder,
  scanConsumerReferences,
} from '../packages/sdk/src/consumer-update/stale-references.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

test('classifies canonical historical records without hiding active code or rewriting bytes', async () => {
  const root = await consumerFixture();
  const oldSha = 'd'.repeat(40);
  const oldDigest = 'e'.repeat(64);
  const archive = 'stitchdevkit-0.2.20.tgz';
  const files = {
    'data/docs/backlog/done/accepted.md': `---\nstatus: done\n---\n${oldSha} ${oldDigest}\n`,
    'data/docs/research/measured.md': `---\ntype: research\n---\n${oldSha}\n${oldDigest}\n${archive}\n`,
    'data/docs/research/previous-release.md': `---\ntype: research\n---\n${oldSha}\n`,
    'data/docs/evidence/measured/measurements.json': JSON.stringify({ archive }),
    'data/docs/architecture/runtime-manifest.json': JSON.stringify({ sourceSha: oldSha }),
    'data/docs/research/config.ts': `export const digest = '${oldDigest}';\n`,
    'data/docs/evidence/measured/config.ts': `export const digest = '${oldDigest}';\n`,
    'data/docs/evidence/measured/Live.mdx': `export const digest = '${oldDigest}';\n<Verifier digest={digest} />\n`,
    'data/docs/research/Live.mdx': `---\ntype: research\n---\nexport const digest = '${oldDigest}';\n`,
    'data/docs/backlog/in-progress/current.md': `---\nstatus: in-progress\n---\n${oldSha}\n`,
    'data/docs/research/unknown.md': `${oldSha}\n`,
  };
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), contents);
  }
  const scan = await scanConsumerReferences({
    consumerRoot: root,
    removedFiles: removed(root),
    ownedFiles: [],
    previousPins: [oldSha, oldDigest],
  });
  expect(scan.historicalReferences).toHaveLength(7);
  expect(
    new Set(scan.historicalReferences.map((reference) => reference.purpose)),
  ).toEqual(new Set(['completed-task', 'research', 'evidence']));
  expect(
    scan.historicalReferences.every((reference) => !('replacement' in reference)),
  ).toBeTrue();
  expect(scan.staleReferences.map((reference) => reference.file)).toEqual([
    'data/docs/architecture/runtime-manifest.json',
    'data/docs/backlog/in-progress/current.md',
    'data/docs/evidence/measured/config.ts',
    'data/docs/evidence/measured/Live.mdx',
    'data/docs/research/config.ts',
    'data/docs/research/Live.mdx',
    'data/docs/research/unknown.md',
  ]);
  expect(
    await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: removed(root),
      ownedFiles: [],
      previousPins: [oldSha, oldDigest],
    }),
  ).toEqual(scan.staleReferences);
  for (const [file, contents] of Object.entries(files))
    expect(await readFile(path.join(root, file), 'utf8')).toBe(contents);
});

test('declared record purposes are independent of gate exclusions and do not hide undeclared pins', async () => {
  const root = await consumerFixture();
  const oldDigest = 'c'.repeat(64);
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await mkdir(path.join(root, 'records/releases'), { recursive: true });
  await writeFile(
    path.join(root, '.devkit/gate.json'),
    JSON.stringify({
      schemaVersion: 1,
      commands: ['bun test'],
      impact: { excludedPaths: [] },
      referencePurposes: [
        {
          paths: ['records/releases/**'],
          purpose: 'historical',
          reason: 'Immutable release observations',
        },
      ],
    }),
  );
  await writeFile(
    path.join(root, 'records/releases/measured.json'),
    JSON.stringify({ suiteDigest: oldDigest }),
  );
  await writeFile(
    path.join(root, 'scripts/release/config.json'),
    JSON.stringify({ expectedSuiteDigest: oldDigest }),
  );
  await writeFile(
    path.join(root, 'records/releases/config.ts'),
    `export const expectedSuiteDigest = '${oldDigest}';\n`,
  );
  await writeFile(
    path.join(root, 'records/releases/Live.mdx'),
    `export const expectedSuiteDigest = '${oldDigest}';\n<Verifier />\n`,
  );
  const scan = await scanConsumerReferences({
    consumerRoot: root,
    removedFiles: [],
    ownedFiles: [],
    previousPins: [oldDigest],
  });
  expect(scan.historicalReferences).toMatchObject([
    {
      file: 'records/releases/measured.json',
      purpose: 'declared-history',
      reason: 'Immutable release observations',
    },
  ]);
  expect(scan.staleReferences).toMatchObject([
    { file: 'records/releases/config.ts', line: 1, name: oldDigest },
    { file: 'records/releases/Live.mdx', line: 1, name: oldDigest },
    { file: 'scripts/release/config.json', line: 1, name: oldDigest },
  ]);
  await writeFile(path.join(root, '.devkit/gate.json'), '{invalid');
  const refusedPolicy = await scanConsumerReferences({
    consumerRoot: root,
    removedFiles: [],
    ownedFiles: [],
    previousPins: [oldDigest],
  });
  expect(refusedPolicy.historicalReferences).toEqual([]);
  expect(refusedPolicy.staleReferences).toHaveLength(4);
});

test('duplicate or malformed record metadata never suppresses an active reference', async () => {
  const root = await consumerFixture();
  const digest = 'f'.repeat(64);
  const records = {
    'docs/backlog/done/duplicate.md': 'status: active\nstatus: done',
    'docs/research/duplicate.md': 'type: active\ntype: research',
    'docs/research/invalid.md': 'type: [research',
    'docs/research/alias.md': 'other: &kind research\ntype: *kind',
  };
  for (const [file, metadata] of Object.entries(records)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), `---\n${metadata}\n---\n${digest}\n`);
  }
  const scan = await scanConsumerReferences({
    consumerRoot: root,
    removedFiles: [],
    ownedFiles: [],
    previousPins: [digest],
  });
  expect(scan.historicalReferences).toEqual([]);
  expect(scan.staleReferences.map((reference) => reference.file)).toEqual(
    Object.keys(records).sort(),
  );
});

async function consumerFixture(): Promise<string> {
  const root = await tempRoot('stale-refs-');
  await mkdir(path.join(root, 'vendor/stitchdevkit'), { recursive: true });
  await mkdir(path.join(root, 'scripts/release'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/left-over'), { recursive: true });
  return root;
}

function removed(root: string): string[] {
  return [
    path.join(root, 'vendor/stitchdevkit/stitchdevkit-0.2.20.manifest.json'),
    path.join(root, 'vendor/stitchdevkit/stitchdevkit-0.2.20.tgz'),
  ];
}

describe('consumer stale version references', () => {
  test('reports a consumer reference to a removed artifact name', async () => {
    const root = await consumerFixture();
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      [
        'export const config = {',
        '  identityFiles: [',
        "    'vendor/stitchdevkit/stitchdevkit-0.2.20.tgz',",
        '  ],',
        '};',
        '',
      ].join('\n'),
    );

    const references = await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: removed(root),
      ownedFiles: [],
    });

    expect(references).toEqual([
      {
        file: 'scripts/release/project-config.ts',
        line: 3,
        name: 'stitchdevkit-0.2.20.tgz',
        kind: 'name',
      },
    ]);
  });

  test('ignores the vendor directory, owned files and node_modules', async () => {
    const root = await consumerFixture();
    const owned = path.join(root, 'package.json');
    await writeFile(
      owned,
      '{"dependencies":{"stitchdevkit":"file:vendor/stitchdevkit/stitchdevkit-0.2.20.tgz"}}\n',
    );
    await writeFile(
      path.join(root, 'vendor/stitchdevkit/stitchdevkit-0.2.20.manifest.json'),
      '{"version":"0.2.20"}\n',
    );
    await writeFile(
      path.join(root, 'node_modules/left-over/index.js'),
      "require('stitchdevkit-0.2.20.tgz');\n",
    );

    const references = await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: removed(root),
      ownedFiles: [owned],
    });

    expect(references).toEqual([]);
  });

  test('does not report a version mentioned without an artifact name', async () => {
    const root = await consumerFixture();
    await writeFile(
      path.join(root, 'CHANGELOG.md'),
      '# Changelog\n\n- upgraded StitchDevKit to 0.2.20\n',
    );

    const references = await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: removed(root),
      ownedFiles: [],
    });

    expect(references).toEqual([]);
  });

  test('reports nothing when the update removes no previous artifact', async () => {
    const root = await consumerFixture();
    await writeFile(
      path.join(root, 'notes.md'),
      'stitchdevkit-0.2.20.tgz is named here\n',
    );

    const references = await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: [],
      ownedFiles: [],
    });

    expect(references).toEqual([]);
  });

  test('reports a pinned digest whose file name is still correct', async () => {
    const root = await consumerFixture();
    const previousDigest = 'a'.repeat(64);
    await writeFile(
      path.join(root, 'evidence-parity.test.ts'),
      ['expect(manifest.suiteDigest).toBe(', `  '${previousDigest}',`, ');', ''].join(
        '\n',
      ),
    );

    const references = await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: removed(root),
      ownedFiles: [],
      previousPins: [previousDigest],
    });

    expect(references).toEqual([
      { file: 'evidence-parity.test.ts', line: 2, name: previousDigest, kind: 'digest' },
    ]);
  });

  test('skips gitignored paths and keeps tracked ones with the same content', async () => {
    const root = await consumerFixture();
    await requireProcess(['git', 'init', '-q'], root);
    await writeFile(path.join(root, '.gitignore'), '.release-artifacts/\n');
    await mkdir(path.join(root, '.release-artifacts'), { recursive: true });
    const line = "  'vendor/stitchdevkit/stitchdevkit-0.2.20.tgz',\n";
    await writeFile(path.join(root, '.release-artifacts/manifest.txt'), line);
    await writeFile(path.join(root, 'scripts/release/project-config.ts'), line);

    const references = await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: removed(root),
      ownedFiles: [],
    });

    expect(references.map((reference) => reference.file)).toEqual([
      'scripts/release/project-config.ts',
    ]);
  });

  test('does not read a tracked index entry that is absent from the working tree', async () => {
    const root = await consumerFixture();
    await requireProcess(['git', 'init', '-q'], root);
    const moved = path.join(root, 'tracked-before-review-move.md');
    await writeFile(moved, 'stitchdevkit-0.2.20.tgz\n');
    await requireProcess(['git', 'add', '--', path.basename(moved)], root);
    await rm(moved);

    expect(
      await findStaleVersionReferences({
        consumerRoot: root,
        removedFiles: removed(root),
        ownedFiles: [],
      }),
    ).toEqual([]);
  });

  test('skips a candidate removed after enumeration and before stat', async () => {
    const root = await consumerFixture();
    const disappearing = path.join(root, 'disappearing.md');
    await writeFile(disappearing, 'stitchdevkit-0.2.20.tgz\n');
    const find = createStaleVersionReferenceFinder({
      async stat(file) {
        if (file === disappearing) await rm(file);
        return stat(file);
      },
      async head(file) {
        return (await readFile(file)).subarray(0, 1024);
      },
      text: (file) => readFile(file, 'utf8'),
    });

    expect(
      await find({
        consumerRoot: root,
        removedFiles: removed(root),
        ownedFiles: [],
      }),
    ).toEqual([]);
  });

  test('does not hide a non-ENOENT candidate read failure', async () => {
    const root = await consumerFixture();
    const denied = path.join(root, 'denied.md');
    await writeFile(denied, 'stitchdevkit-0.2.20.tgz\n');
    const find = createStaleVersionReferenceFinder({
      async stat(file) {
        if (file === denied)
          throw Object.assign(new Error('candidate read denied'), { code: 'EACCES' });
        return stat(file);
      },
      async head(file) {
        return (await readFile(file)).subarray(0, 1024);
      },
      text: (file) => readFile(file, 'utf8'),
    });

    await expect(
      find({
        consumerRoot: root,
        removedFiles: removed(root),
        ownedFiles: [],
      }),
    ).rejects.toThrow('candidate read denied');
  });

  test('reports nothing when an already applied update removes nothing', async () => {
    const root = await consumerFixture();
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      "  'vendor/stitchdevkit/stitchdevkit-0.2.20.tgz',\n",
    );

    /*
     * Re-running an applied update: every previous path equals its target, so
     * the transaction deletes nothing and the caller passes nothing removed.
     * The names in the consumer are current, not stale.
     */
    const references = await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: [],
      ownedFiles: [],
      previousPins: [],
    });

    expect(references).toEqual([]);
  });

  test('stays silent in paths the consumer excluded from its gate impact', async () => {
    const root = await consumerFixture();
    const previousDigest = 'b'.repeat(64);
    await mkdir(path.join(root, '.devkit'), { recursive: true });
    await writeFile(
      path.join(root, '.devkit/gate.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        commands: ['bun run gate'],
        impact: { excludedPaths: ['docs/**'] },
      })}\n`,
    );
    await mkdir(path.join(root, 'docs/backlog/done'), { recursive: true });
    /* A closed task records the suite it adopted; that fact must not change. */
    await writeFile(
      path.join(root, 'docs/backlog/done/adoption.md'),
      `accepted suiteDigest ${previousDigest}\n`,
    );
    /* The same digest where the consumer does maintain it. */
    await writeFile(
      path.join(root, 'scripts/release/evidence-parity.test.ts'),
      `expect(digest).toBe('${previousDigest}');\n`,
    );

    const references = await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: removed(root),
      ownedFiles: [],
      previousPins: [previousDigest],
    });

    expect(references.map((reference) => reference.file)).toEqual([
      'scripts/release/evidence-parity.test.ts',
    ]);
  });

  test('reports everywhere when the consumer declares no gate', async () => {
    const root = await consumerFixture();
    const previousDigest = 'c'.repeat(64);
    await mkdir(path.join(root, 'docs'), { recursive: true });
    await writeFile(path.join(root, 'docs/notes.md'), `pinned ${previousDigest}\n`);

    const references = await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: removed(root),
      ownedFiles: [],
      previousPins: [previousDigest],
    });

    expect(references.map((reference) => reference.file)).toEqual(['docs/notes.md']);
  });

  test('still reports when the consumer is not a git repository', async () => {
    const root = await consumerFixture();
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      "  'vendor/stitchdevkit/stitchdevkit-0.2.20.tgz',\n",
    );

    const references = await findStaleVersionReferences({
      consumerRoot: root,
      removedFiles: removed(root),
      ownedFiles: [],
    });

    expect(references.map((reference) => reference.file)).toEqual([
      'scripts/release/project-config.ts',
    ]);
  });
});

/*
 * Moving from the three packages to one, a consumer's own code still names the old ones: an import,
 * a package script that runs a file inside `node_modules/@stitchdevkit/dist`, a parity test that
 * expects the old receipt keys. Each is named by file and line, in code and configuration only —
 * the same name in docs or a changelog is history — and a package script is read in the form the
 * update writes, because the updater owns that file's dependency keys.
 */
test('source declared as recorded is history even when executable, and the same path undeclared stays reported', async () => {
  const root = await consumerFixture();
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await mkdir(path.join(root, 'data/repros'), { recursive: true });
  const pinned = 'a'.repeat(64);
  const repro = `const SUITE = '${pinned}';\n`;
  await writeFile(path.join(root, 'data/repros/incident.ts'), repro);
  const declare = (recordedSource: boolean) =>
    writeFile(
      path.join(root, '.devkit/gate.json'),
      JSON.stringify({
        schemaVersion: 1,
        commands: ['bun test'],
        impact: { excludedPaths: [] },
        referencePurposes: [
          {
            paths: ['data/repros/**'],
            purpose: 'historical',
            reason: 'A reproduction kept as it ran',
            ...(recordedSource ? { recordedSource } : {}),
          },
        ],
      }),
    );
  const scan = () =>
    scanConsumerReferences({
      consumerRoot: root,
      removedFiles: [],
      ownedFiles: [],
      previousPins: [pinned],
    });
  await declare(true);
  const recorded = await scan();
  expect(recorded.staleReferences).toEqual([]);
  expect(recorded.historicalReferences).toMatchObject([
    { file: 'data/repros/incident.ts', purpose: 'declared-history' },
  ]);
  /* The negative control: without the declaration the same executable file is reported. */
  await declare(false);
  expect((await scan()).staleReferences).toMatchObject([
    { file: 'data/repros/incident.ts', name: pinned },
  ]);
  expect(await readFile(path.join(root, 'data/repros/incident.ts'), 'utf8')).toBe(repro);
});
