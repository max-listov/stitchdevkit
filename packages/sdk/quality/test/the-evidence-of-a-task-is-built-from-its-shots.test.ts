import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type EvidenceManifest, EvidenceManifestSchema } from 'stitchdevkit/evidence';
import { needs, testRequiring } from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../../release/src/devkit-cli.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { buildTaskEvidence } from '../src/evidence-build/build.ts';
import { capturedRecently } from '../src/evidence-build/draft.ts';
import { asciiSlug } from '../src/evidence-build/slug.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const TASK_NAME = '2026-09-23-x';
const TASK = `# x

## Acceptance

- [x] The panel opens without a crash and shows what was spent
      by each model
  - Verified: seen.
- [ ] A reaction arrives in real time
`;

/** The head of a PNG, which is what its type is read from. */
const PNG = new Uint8Array(33);
PNG.set([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG = new Uint8Array(68);
JPEG.set([0xff, 0xd8, 0xff, 0xe0]);

interface Seeded {
  readonly root: string;
  readonly task: string;
  readonly folder: string;
}

async function seed(
  manifest: unknown,
  files: Record<string, Uint8Array | string> = {},
  options: { readonly docs?: string; readonly passport?: object } = {},
): Promise<Seeded> {
  const root = await tempRoot('task-evidence-');
  const docs = path.join(root, options.docs ?? 'docs');
  const task = path.join(docs, 'backlog/done', `${TASK_NAME}.md`);
  const folder = path.join(docs, 'evidence', TASK_NAME);
  await mkdir(path.dirname(task), { recursive: true });
  await mkdir(folder, { recursive: true });
  await mkdir(path.join(root, '.git'));
  await writeFile(task, TASK);
  if (options.passport)
    await writeFile(path.join(root, '.passport.json'), JSON.stringify(options.passport));
  for (const [name, content] of Object.entries(files))
    await writeFile(path.join(folder, name), content);
  await writeFile(path.join(folder, 'evidence.json'), JSON.stringify(manifest));
  return { root, task, folder };
}

const draft = (items: readonly object[], round: object = {}) => ({
  version: 3,
  rounds: [{ capturedAt: '2026-09-23 12:00 +07:00', ...round, items }],
});

const PANEL = {
  name: 'Панель',
  shots: [
    { file: 'before-panel.png', state: 'before' },
    { file: 'after-panel.png', state: 'after' },
  ],
};
const FRAMES = { 'before-panel.png': PNG, 'after-panel.png': PNG, 'mobile.png': PNG };

async function manifestIn(folder: string): Promise<EvidenceManifest> {
  return EvidenceManifestSchema.parse(
    JSON.parse(await readFile(path.join(folder, 'evidence.json'), 'utf8')),
  );
}

async function check(cwd: string, target: string) {
  const said: string[] = [];
  const code = await runSemanticCli(['evidence', target], {
    cwd,
    packageRoot: PACKAGE_ROOT,
    out: (line) => said.push(line),
    err: (line) => said.push(line),
  });
  return { code, said: said.join('\n') };
}

describe('the evidence of a task is built from its shots', () => {
  test('a draft gets the path of its task and ids, and the check of the task takes it', async () => {
    const { root, task, folder } = await seed(
      draft([
        PANEL,
        { name: 'Телефон', shots: [{ file: 'mobile.png', caption: 'phone' }] },
      ]),
      FRAMES,
    );
    const built = await buildTaskEvidence(task, { keepStills: true });
    const written = await manifestIn(folder);
    expect(written.task).toBe(`docs/backlog/done/${TASK_NAME}.md`);
    expect(written.rounds[0]?.id).toBe('r1');
    expect(written.rounds[0]?.items.map(({ id }) => id)).toEqual(['panel', 'mobile']);
    expect(written.rounds[0]?.source).toBeUndefined();
    expect(built.section).toContain(`![phone](../../evidence/${TASK_NAME}/mobile.png)`);
    expect(built.section).toContain('![Before](');
    expect(await check(root, task)).toMatchObject({ code: 0 });
    /* Building again changes nothing. */
    await buildTaskEvidence(task, { keepStills: true });
    expect(await manifestIn(folder)).toEqual(written);
  });

  test('two items of one name get two ids, and an id that is written stays', async () => {
    const item = (id?: string) => ({
      ...(id === undefined ? {} : { id }),
      name: 'Phone',
      shots: [{ file: 'mobile.png' }],
    });
    const { task, folder } = await seed(draft([item(), item('phone'), item()]), FRAMES);
    await buildTaskEvidence(task, { keepStills: true });
    const ids = (await manifestIn(folder)).rounds[0]?.items.map(({ id }) => id);
    expect(ids).toEqual(['phone-2', 'phone', 'phone-3']);
    expect(asciiSlug('Crème brûlée: 2 шт.')).toBe('creme-brulee-2');
  });

  test('the section speaks the words of the repository', async () => {
    const { task } = await seed(draft([PANEL]), FRAMES, {
      passport: {
        schemaVersion: 1,
        identity: { repositoryId: 'example/app' },
        rules: {
          noBiomeProfile: 'a fixture',
          scan: { roots: ['src'] },
          vocabulary: 'ru',
        },
      },
    });
    const text = (await readFile(task, 'utf8')).replace('Acceptance', 'Приёмка');
    await writeFile(task, text);
    const { section } = await buildTaskEvidence(task, { keepStills: true });
    expect(section).toContain('![Было](');
    expect(section).toContain('![Стало](');
  });

  test('a task in the documents of a project inside a repository is named from the root', async () => {
    const docs = 'data/projects/widget/docs';
    const { root, task, folder } = await seed(
      draft([{ name: 'Result', shots: [{ file: 'shot.txt' }] }]),
      { 'shot.txt': 'visible' },
      { docs },
    );
    await buildTaskEvidence(task);
    const written = await manifestIn(folder);
    expect(written.task).toBe(`${docs}/backlog/done/${TASK_NAME}.md`);
    expect(await check(root, task)).toMatchObject({ code: 0 });
    /* The path from the root is the identity: the same name in another project is another task. */
    await writeFile(
      path.join(folder, 'evidence.json'),
      JSON.stringify({ ...written, task: `docs/backlog/done/${TASK_NAME}.md` }),
    );
    const foreign = await check(root, task);
    expect(foreign.code).toBe(1);
    expect(foreign.said).toContain('the manifest is of another task');
  });

  test('the formatter of the repository writes the manifest, and its refusal gives the draft back', async () => {
    const { root, task, folder } = await seed(draft([PANEL]), FRAMES);
    const bin = path.join(root, 'node_modules/.bin');
    const biome = path.join(bin, 'biome');
    const manifest = path.join(folder, 'evidence.json');
    const before = await readFile(manifest, 'utf8');
    await mkdir(bin, { recursive: true });
    await writeFileExactMode(biome, '#!/bin/sh\necho "parse error" >&2\nexit 1\n', {
      mode: 0o755,
    });
    await expect(buildTaskEvidence(task, { keepStills: true })).rejects.toThrow(
      /evidence-format-failed.*parse error/su,
    );
    expect(await readFile(manifest, 'utf8')).toBe(before);
    await writeFileExactMode(
      biome,
      '#!/bin/sh\necho "$PWD|$*" > "$(dirname "$0")/called"\n',
      {
        mode: 0o755,
      },
    );
    await buildTaskEvidence(task, { keepStills: true });
    expect(await readFile(path.join(bin, 'called'), 'utf8')).toBe(
      `${root}|format --write --no-errors-on-unmatched ${manifest}\n`,
    );
  });
});

describe('a refusal leaves the folder as it was', () => {
  const cases: [string, unknown, Record<string, Uint8Array | string>, string][] = [
    ['another version', { version: 2, task: 'x', rounds: [] }, {}, 'version'],
    [
      'a claim no acceptance item has',
      draft([{ name: 'M', shots: [{ file: 'mobile.png' }], proves: ['no such item'] }]),
      FRAMES,
      'which no acceptance item of',
    ],
    [
      'a missing file',
      draft([{ name: 'A', shots: [{ file: 'gone.png' }, { file: 'mobile.png' }] }]),
      FRAMES,
      'gone.png',
    ],
    [
      'a path out of the folder',
      draft([{ name: 'A', shots: [{ file: '../shot.png' }] }]),
      {},
      'file',
    ],
    [
      'a result without what it is compared with',
      draft([{ name: 'A', shots: [{ file: 'mobile.png', state: 'after' }] }]),
      FRAMES,
      'before',
    ],
    [
      'a field the form does not have',
      draft([{ ...PANEL, colour: 1 }]),
      FRAMES,
      'colour',
    ],
  ];
  for (const [name, manifest, files, reason] of cases)
    test(name, async () => {
      const { task, folder } = await seed(manifest, files);
      const before = await readFile(path.join(folder, 'evidence.json'), 'utf8');
      await expect(buildTaskEvidence(task)).rejects.toThrow(reason);
      expect((await readdir(folder)).sort()).toEqual(
        ['evidence.json', ...Object.keys(files)].sort(),
      );
      expect(await readFile(path.join(folder, 'evidence.json'), 'utf8')).toBe(before);
    });

  test('a file that is no task and a folder without a draft', async () => {
    const { root, task, folder } = await seed(draft([PANEL]), FRAMES);
    await expect(buildTaskEvidence(path.join(root, 'README.md'))).rejects.toThrow(
      'evidence-not-a-task',
    );
    await expect(buildTaskEvidence(task.replace(TASK_NAME, 'other'))).rejects.toThrow(
      'evidence-task-missing',
    );
    await writeFile(path.join(path.dirname(task), 'bare.md'), TASK);
    await expect(
      buildTaskEvidence(path.join(path.dirname(task), 'bare.md')),
    ).rejects.toThrow('evidence-draft-missing');
    expect(await readdir(folder)).toHaveLength(4);
  });
});

describe('the shots of the last round are stored in the form a repository keeps', () => {
  test('a JPEG named .png gets the name of what it is', async () => {
    const { root, task, folder } = await seed(
      {
        ...draft([{ id: 'shot', name: 'Shot', shots: [{ file: 'shot.png' }] }], {
          id: 'r1',
        }),
        task: `docs/backlog/done/${TASK_NAME}.md`,
      },
      { 'shot.png': JPEG },
    );
    const wrong = await check(root, task);
    expect(wrong.code).toBe(1);
    expect(wrong.said).toContain('contents do not match its .png extension');
    await buildTaskEvidence(task);
    expect((await manifestIn(folder)).rounds[0]?.items[0]?.shots[0]?.file).toBe(
      'shot.jpg',
    );
    expect((await readdir(folder)).sort()).toEqual(['evidence.json', 'shot.jpg']);
    expect(await check(root, task)).toMatchObject({ code: 0 });
  });

  testRequiring(needs.command('ffmpeg'))(
    'a picture becomes a smaller WebP and a recording an mp4, beside those of an earlier round',
    async () => {
      const earlier = { id: 'old', name: 'Old', shots: [{ file: 'flow.mp4' }] };
      const manifest = {
        version: 3,
        rounds: [
          { id: 'r1', capturedAt: '2026-09-20 12:00 +07:00', items: [earlier] },
          ...draft([
            {
              name: 'Flow',
              shots: [{ file: 'flow.mov' }],
              proves: ['shows what was spent by each model'],
            },
            { name: 'Still', shots: [{ file: 'still.png' }] },
          ]).rounds,
        ],
      };
      const { root, task, folder } = await seed(manifest);
      const paint = (seconds: string, codec: string[], file: string) =>
        runProcess(
          [
            'ffmpeg',
            '-v',
            'error',
            '-f',
            'lavfi',
            '-i',
            'testsrc=size=321x181:rate=10',
            '-t',
            seconds,
            ...codec,
            path.join(folder, file),
          ],
          root,
        );
      const made = await Promise.all([
        paint('1', ['-c:v', 'libx264', '-vf', 'crop=320:180'], 'flow.mp4'),
        paint('1', ['-c:v', 'mjpeg'], 'flow.mov'),
        paint('0.1', ['-frames:v', '1', '-compression_level', '0'], 'still.png'),
      ]);
      expect(made.map(({ exitCode }) => exitCode)).toEqual([0, 0, 0]);
      const old = await readFile(path.join(folder, 'flow.mp4'));

      const built = await buildTaskEvidence(task);
      expect((await readdir(folder)).sort()).toEqual([
        'evidence.json',
        'flow-2.mp4',
        'flow.mp4',
        'still.webp',
      ]);
      expect(await readFile(path.join(folder, 'flow.mp4'))).toEqual(old);
      expect((await stat(path.join(folder, 'flow-2.mp4'))).size).toBeGreaterThan(0);
      expect(built.notes.join('\n')).toContain('flow.mov → flow-2.mp4');
      expect(built.section).toContain('[flow-2.mp4](');
      expect((await manifestIn(folder)).rounds[1]).toMatchObject({
        id: 'r2',
        items: [
          { id: 'flow', shots: [{ file: 'flow-2.mp4' }] },
          { id: 'still', shots: [{ file: 'still.webp' }] },
        ],
      });
      expect(await check(root, task)).toMatchObject({ code: 0 });
    },
  );

  test('a round of the last two days is of HEAD, an older one and one without a time are of nobody', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    expect(capturedRecently('2026-12-01 19:30 +08:00', now)).toBe(true);
    expect(capturedRecently('2026-11-30 13:00 +0000', now)).toBe(true);
    expect(capturedRecently('2026-11-12 10:35 +08:00', now)).toBe(false);
    expect(capturedRecently('12 November', now)).toBe(false);
  });
});

describe('devkit quality evidence takes a task and the documents by themselves', () => {
  const ready = (proves: string) => ({
    ...draft(
      [{ id: 'panel', name: 'Panel', shots: [{ file: 'mobile.png' }], proves: [proves] }],
      { id: 'r1' },
    ),
    task: `docs/backlog/done/${TASK_NAME}.md`,
  });

  test('only the check of the task asks what the evidence claims', async () => {
    const { root, task } = await seed(ready('no such item'), FRAMES);
    const asked = await check(root, task);
    expect(asked.code).toBe(1);
    expect(asked.said).toContain('panel proves «no such item»');
    for (const target of ['.', 'docs'])
      expect(await check(root, target)).toEqual({
        code: 0,
        said: '✅ evidence: 1 folder(s) verified',
      });
  });

  test('a claim may be a part of an item that is wrapped, and not of what verified it', async () => {
    const wrapped = await seed(ready('WHAT WAS SPENT by each model'), FRAMES);
    expect(await check(wrapped.root, wrapped.task)).toMatchObject({ code: 0 });
    const field = await seed(ready('Verified: seen'), FRAMES);
    expect(await check(field.root, field.task)).toMatchObject({ code: 1 });
  });

  test('a task without evidence and a file that is no task are said', async () => {
    const { root, task } = await seed(ready('real time'), FRAMES);
    await writeFile(path.join(path.dirname(task), 'bare.md'), TASK);
    const bare = await check(root, 'docs/backlog/done/bare.md');
    expect(bare.code).toBe(1);
    expect(bare.said).toContain('bare.md has no evidence');
    await writeFile(path.join(root, 'README.md'), '# x\n');
    expect(await check(root, 'README.md')).toMatchObject({ code: 2 });
  });
});

describe('devkit evidence build', () => {
  const run = async (cwd: string, args: readonly string[]) => {
    let stdout = '';
    let stderr = '';
    const code = await runDevkitCli({
      args: ['evidence', ...args],
      cwd,
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
    });
    return { code, stdout, stderr };
  };

  test('prints the section alone, answers in JSON, and refuses what it does not know', async () => {
    const { root, task, folder } = await seed(draft([PANEL]), FRAMES);
    const built = await run(root, ['build', path.relative(root, task), '--keep-png']);
    expect(built).toMatchObject({ code: 0 });
    expect(built.stdout).toStartWith('## Evidence\n');
    const json = await run(root, ['build', task, '--keep-png', '--json']);
    expect(JSON.parse(json.stdout)).toMatchObject({
      schema: 'evidence-build/v1',
      round: 'r1',
    });
    expect(await run(root, ['build', task, '--fast'])).toMatchObject({ code: 2 });
    expect(await run(root, ['build'])).toMatchObject({ code: 2 });
    expect(await run(root, ['draw'])).toMatchObject({ code: 2 });
    expect(await run(root, ['build', 'none.md'])).toMatchObject({ code: 2 });
    expect(await run(root, ['check', task])).toEqual({
      code: 0,
      stdout: '✅ evidence: 1 folder(s) verified\n',
      stderr: '',
    });
    await rm(path.join(folder, 'after-panel.png'));
    expect(await run(root, ['check'])).toMatchObject({ code: 1 });
    expect(await run(root, ['check', '--write'])).toMatchObject({ code: 2 });
    expect((await run(root, ['build', '--help'])).stdout).toContain('--keep-png');
  });
});
