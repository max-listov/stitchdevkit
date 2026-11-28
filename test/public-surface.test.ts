import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { preservePrivateEvidence } from '../scripts/private-evidence-preserve.ts';
import {
  applyPublicationExemptions,
  CURRENT_PUBLICATION_PATHS,
  inspectPublicationPaths,
  inspectPublicationText,
  isPublicationTextPath,
  type PublicationPrivacyFinding,
  privateShapes,
  readTrackedPublicationBytes,
  readTrackedPublicationText,
  readTrackedPublicationTexts,
  trackedPublicationFiles,
} from '../scripts/publication-privacy.ts';
import { inspectPublicationBytes } from '../scripts/publication-privacy-bytes.ts';
import { auditPublicationReadiness } from '../scripts/publication-readiness-audit.ts';
import { withPublishedDependencyBytes } from '../scripts/publication-upstream.ts';
import { packSdkArtifact } from './fixtures/pack-sdk-artifact.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

async function commandOutput(root: string, args: string[]): Promise<string> {
  const { stdout } = await runProcess(['git', '-C', root, ...args], root, {
    exact: true,
  });
  return stdout;
}

/**
 * The detector's own body and its tests contain what the detector looks for,
 * and there is no way around that: a rule proved against text that does not
 * match it is not proved at all.
 *
 * Granted per rule with its reason rather than by exempting the two files
 * whole. A whole-file allowance hides the next real finding in the same file,
 * and nothing notices when the reason stops applying — these are refused if
 * they ever excuse nothing.
 */
const SELF_EXEMPTIONS = [
  {
    file: 'scripts/publication-privacy.ts',
    rule: 'agent or session routing metadata',
    because: 'the rule names the routing keys it refuses, so it matches itself',
  },
  {
    file: 'test/public-surface.test.ts',
    rule: 'non-synthetic Linux home path',
    because: 'fixtures assert the shape is caught, which requires writing it',
  },
  {
    file: 'test/public-surface.test.ts',
    rule: 'non-synthetic macOS home path',
    because: 'fixtures assert the shape is caught, which requires writing it',
  },
  {
    file: 'test/public-surface.test.ts',
    rule: 'private fleet-style node identity',
    because: 'a synthetic node name proves the identity shape is recognised',
  },
  {
    file: 'test/public-surface.test.ts',
    rule: 'credential embedded in a URL',
    because: 'a fabricated credential proves the URL shape is recognised',
  },
];

const tempRoot = temporaryRoots();

describe('public surface', () => {
  test('source contains no internal task queue or research archive', async () => {
    const repositoryRoot = path.resolve(import.meta.dir, '..');
    const entries = await readdir(path.join(repositoryRoot, 'docs'), {
      recursive: true,
      withFileTypes: true,
    });
    expect(
      entries
        .filter((entry) => entry.isFile())
        .map((entry) =>
          path.relative(repositoryRoot, path.join(entry.parentPath, entry.name)),
        )
        .filter(
          (file) => file.startsWith('docs/backlog/') || file.startsWith('docs/research/'),
        ),
    ).toEqual([]);
  });

  test('historical documentation has no privacy exemption', async () => {
    const root = await tempRoot('historical-docs-');
    await mkdir(path.join(root, 'docs/decisions'), { recursive: true });
    await writeFile(
      path.join(root, 'docs/decisions/history.md'),
      'responsible: private session',
    );
    expect(CURRENT_PUBLICATION_PATHS).toContain('docs');
    expect(await inspectPublicationPaths({ root, paths: ['docs'] })).toEqual([
      {
        file: 'docs/decisions/history.md',
        line: 1,
        rule: 'agent or session routing metadata',
        scope: 'working-tree',
      },
    ]);
  });

  test('preserves exact private evidence under an owner-only crosswalk', async () => {
    const root = await tempRoot('private-evidence-source-');
    const privateRoot = await tempRoot('private-evidence-target-');
    await writeFile(
      path.join(root, 'evidence.md'),
      'workspaceRoot: /home/personal-account/private-project\n',
    );
    for (const args of [
      ['init', '-b', 'main'],
      ['config', 'user.email', 'fixture@example.test'],
      ['config', 'user.name', 'Fixture'],
      ['add', 'evidence.md'],
      ['commit', '-m', 'fixture'],
    ]) {
      await requireProcess(['git', ...args], root);
    }

    const first = await preservePrivateEvidence({ repositoryRoot: root, privateRoot });
    const second = await preservePrivateEvidence({ repositoryRoot: root, privateRoot });
    expect(second).toEqual(first);
    expect(first.records).toHaveLength(1);
    const record = first.records[0];
    if (!record) throw new Error('Private evidence record is missing');
    expect(record.sourceSha256).toBe(record.destinationSha256);
    expect(
      await readFile(path.join(privateRoot, record.destinationRelativePath), 'utf8'),
    ).toContain('/home/personal-account/private-project');
    expect((await stat(privateRoot)).mode & 0o077).toBe(0);
    expect(
      (await stat(path.join(privateRoot, first.sourceHead, 'crosswalk.json'))).mode &
        0o077,
    ).toBe(0);
  });

  test('the complete current-facing and package surface is structurally public-safe', async () => {
    const repositoryRoot = path.resolve(import.meta.dir, '..');
    expect(
      await inspectPublicationPaths({
        root: repositoryRoot,
        paths: CURRENT_PUBLICATION_PATHS,
        scope: 'working-tree',
        exemptions: SELF_EXEMPTIONS,
      }),
    ).toEqual([]);
  });

  /*
   * The scope nobody was reading.
   *
   * The working tree says whether a leak is about to be written and the packed
   * artifact says whether one ships; neither says whether one is already in
   * history, and a commit is what makes it permanent. This repository's history
   * is not published, so the answer is also the inventory a publication
   * decision would need — taken blind until now.
   */
  test('the tracked surface carries no private fact either', async () => {
    const repositoryRoot = path.resolve(import.meta.dir, '..');
    const files = await trackedPublicationFiles(
      repositoryRoot,
      CURRENT_PUBLICATION_PATHS,
    );
    expect(files.length).toBeGreaterThan(0);
    const findings: PublicationPrivacyFinding[] = [];
    const blobs = await readTrackedPublicationBytes(repositoryRoot, files);
    /* One batch for every file, and what it reads for text files is what one blob read gives. */
    expect([...blobs.keys()]).toEqual(files);
    const textFiles = files.filter(isPublicationTextPath);
    for (const file of [
      textFiles[0],
      textFiles[Math.floor(textFiles.length / 2)],
      textFiles.at(-1),
    ])
      if (file)
        expect(new TextDecoder().decode(blobs.get(file))).toBe(
          await readTrackedPublicationText(repositoryRoot, file),
        );
    for (const [file, contents] of blobs)
      findings.push(
        ...inspectPublicationBytes(
          file,
          contents,
          (text, context) =>
            inspectPublicationText(file, text, {
              scope: 'tracked',
              httpUrlPathnames: context !== 'binary',
            }),
          isPublicationTextPath(file),
        ),
      );
    expect(applyPublicationExemptions(findings, SELF_EXEMPTIONS)).toEqual([]);
  }, 120_000);

  test('recognises structural private facts without carrying a private-name denylist', () => {
    const samples = [
      'responsible: Example Harness · model · session',
      'stateRoot: /Users/personal-account/Library/Application Support/Tool',
      'workspaceRoot: /home/personal-account/project',
      'installed on ORG-PRODUCTION-NODE',
      'https://user:secret@example.test/archive',
    ];
    expect(
      samples.flatMap((sample) => inspectPublicationText('fixture.txt', sample)),
    ).toHaveLength(samples.length);
    expect(inspectPublicationText('safe.txt', '/Users/example-user/project')).toEqual([]);
  });

  test('fails closed for missing, unsupported and packed-only contaminated inputs', async () => {
    const root = await tempRoot('publication-surface-');
    await mkdir(path.join(root, 'package'), { recursive: true });
    await writeFile(
      path.join(root, 'package', 'generated.md'),
      '/home/personal-account/private\n',
    );
    expect(await inspectPublicationPaths({ root, paths: ['package'] })).toEqual([
      {
        file: 'package/generated.md',
        line: 1,
        rule: 'non-synthetic Linux home path',
        scope: 'working-tree',
      },
    ]);
    await writeFile(path.join(root, 'package', 'opaque.bin'), Buffer.from([0, 1, 2]));
    await expect(inspectPublicationPaths({ root, paths: ['package'] })).rejects.toThrow(
      'no declared scanner',
    );
    await expect(inspectPublicationPaths({ root, paths: ['missing'] })).rejects.toThrow(
      'missing',
    );
    await mkdir(path.join(root, 'empty-directory'));
    expect(await inspectPublicationPaths({ root, paths: ['empty-directory'] })).toEqual(
      [],
    );
    await writeFile(path.join(root, 'required.md'), 'present\n');
    expect(await inspectPublicationPaths({ root, paths: ['required.md'] })).toEqual([]);
    await rm(path.join(root, 'required.md'));
    await expect(
      inspectPublicationPaths({ root, paths: ['required.md'] }),
    ).rejects.toThrow('missing');
  });

  test('inspects the exact prepared bytes of the single published package', async () => {
    const repositoryRoot = path.resolve(import.meta.dir, '..');
    const root = await tempRoot('publication-pack-');
    const name = 'stitchdevkit';
    const outputRoot = path.join(root, 'artifact');
    await mkdir(outputRoot, { recursive: true });
    const { archivePath } = await packSdkArtifact(
      path.join(repositoryRoot, 'packages/sdk'),
      outputRoot,
    );
    const extracted = path.join(root, 'extracted');
    await mkdir(extracted, { recursive: true });
    const { exitCode: code, stderr } = await runProcess(
      ['tar', '-xzf', archivePath, '-C', extracted],
      process.cwd(),
    );
    if (code !== 0) throw new Error(`Cannot inspect packed ${name}: ${stderr}`);
    expect(
      JSON.parse(await readFile(path.join(extracted, 'package/package.json'), 'utf8')),
    ).toMatchObject({ name });
    expect(
      await withPublishedDependencyBytes(
        { root: extracted, lockfile: path.join(repositoryRoot, 'bun.lock') },
        async (publishedDependencies) =>
          await inspectPublicationPaths({
            root: extracted,
            paths: ['package'],
            scope: 'packed',
            publishedDependencies,
          }),
      ),
    ).toEqual([]);
  }, 120_000);

  test('keeps whole-repository readiness blocked while history and remote assets are uncleared', async () => {
    const report = await auditPublicationReadiness(path.resolve(import.meta.dir, '..'));
    expect(report.currentTree).toEqual({ status: 'ready', findings: 0 });
    expect(report.packages.every((entry) => entry.status === 'ready')).toBe(true);
    expect(report.reachableGit.status).toBe('unreviewed');
    expect(report.releaseAttachments.status).toBe('unverified');
    expect(report.verdict).toBe('not-ready');
  }, 120_000);
});

/*
 * Three scopes, three questions, and only one of them permanent.
 *
 * An adopting repository pointed this scanner at a working tree and got two
 * findings that looked like a disaster; neither was committed nor packed —
 * local residue from running a template. Its own single real finding was in the
 * tracked set, which no working-tree or packed scan reports, because a name
 * reachable only through history is invisible to both.
 */
describe('publication scopes and portable conventions', () => {
  test('the tracked scope reports what the working tree no longer shows', async () => {
    const root = await tempRoot('publication-scope-');
    const run = async (...args: string[]) => {
      await requireProcess(['git', '-C', root, ...args], root);
    };
    await run('init', '-q');
    await run('config', 'user.email', 'fixture-user@example.invalid');
    await run('config', 'user.name', 'fixture');
    await mkdir(path.join(root, 'docs'), { recursive: true });
    await writeFile(path.join(root, 'docs', 'note.md'), 'see /home/someone/secret/\n');
    await run('add', '--all');
    await run('commit', '-q', '-m', 'note');
    /* The working tree is cleaned; history keeps the name regardless. */
    await writeFile(path.join(root, 'docs', 'note.md'), 'see the operator handbook\n');

    const workingTree = await inspectPublicationPaths({
      root,
      paths: ['docs'],
      scope: 'working-tree',
    });
    expect(workingTree).toEqual([]);

    const tracked = await trackedPublicationFiles(root, ['docs']);
    expect(tracked).toEqual(['docs/note.md']);
    const committed = await commandOutput(root, ['show', 'HEAD:docs/note.md']);
    expect(await readTrackedPublicationText(root, 'docs/note.md')).toBe(committed);
    await rm(path.join(root, 'docs', 'note.md'));
    expect(await readTrackedPublicationText(root, 'docs/note.md')).toBe(committed);
    /* The batch reads the same bytes, and a path the index does not hold is refused by name. */
    expect(await readTrackedPublicationTexts(root, ['docs/note.md'])).toEqual(
      new Map([['docs/note.md', committed]]),
    );
    await expect(
      readTrackedPublicationTexts(root, ['docs/note.md', 'docs/absent.md']),
    ).rejects.toThrow('Tracked publication blob unreadable: docs/absent.md');
    expect(
      inspectPublicationText('docs/note.md', committed, { scope: 'tracked' }),
    ).toMatchObject([{ rule: 'non-synthetic Linux home path', scope: 'tracked' }]);
  });

  test('a repository supplying its own conventions is not subject to this one', () => {
    const line = 'postgres://postgres:postgres@localhost/app and /home/someone/work/';
    expect(inspectPublicationText('ci.yml', line)).not.toEqual([]);
    expect(
      inspectPublicationText('ci.yml', line, {
        shapes: privateShapes({
          linuxHomeNames: ['someone'],
          macHomeNames: [],
          credentialPairs: ['postgres:postgres'],
        }),
      }),
    ).toEqual([]);
  });

  test('an exemption that excused nothing is refused rather than kept', () => {
    expect(() =>
      applyPublicationExemptions(
        [
          {
            file: 'a.md',
            line: 1,
            rule: 'private fleet-style node identity',
            scope: 'tracked',
          },
        ],
        [
          {
            file: 'a.md',
            rule: 'private fleet-style node identity',
            because: 'a fixture name',
          },
          {
            file: 'gone.md',
            rule: 'non-synthetic Linux home path',
            because: 'deleted last week',
          },
        ],
      ),
    ).toThrow('matched nothing');
  });
});
