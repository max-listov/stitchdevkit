import { expect, test } from 'bun:test';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { DevkitDocCheckOutputSchema } from '../src/doc-cli-schema.ts';
import { CLI } from './fixtures/task-backlog.ts';

const tempRoot = temporaryRoots();
const TASK = '2026-12-31-round-the-totals.md';

/** A machine with two repositories in the folder it names, and a check of one document in the first. */
async function machine() {
  const node = await tempRoot('links-elsewhere-');
  const folder = path.join(node, 'projects');
  const write = async (file: string, text: string) => {
    await mkdir(path.dirname(path.join(node, file)), { recursive: true });
    await writeFile(path.join(node, file), text);
  };
  await write('etc/stitch/projects', `${folder}\n`);
  for (const name of ['shop', 'library']) {
    await mkdir(path.join(folder, name, '.git'), { recursive: true });
    await write(
      `projects/${name}/.passport.json`,
      `${JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: `example/${name}`,
          project: name,
          policy: 'own-private',
        },
      })}\n`,
    );
  }
  await write(`projects/library/docs/backlog/inbox/${TASK}`, '---\ntitle: Round\n---\n');
  await write('projects/library/docs/guide.md', '# Guide\n');
  await write('projects/shop/docs/near.md', '# Near\n');
  return {
    library: path.join(folder, 'library'),
    check: async (...links: string[]) => {
      await write(
        'projects/shop/docs/notes.md',
        `# Notes\n\n${links.map((link) => `- [A document](${link})`).join('\n')}\n`,
      );
      const { stdout } = await runProcess(
        [process.execPath, CLI, 'doc', 'check', 'docs/notes.md', '--json'],
        path.join(folder, 'shop'),
        { environmentWith: { DEVKIT_NODE_ROOT: node } },
      );
      const { links: broken, linksNotChecked } = DevkitDocCheckOutputSchema.parse(
        JSON.parse(stdout),
      );
      const said = (list: typeof broken) =>
        list.map(({ target, message }) => `${target}: ${message}`);
      return { broken: said(broken), notChecked: said(linksNotChecked) };
    },
  };
}

test('a document of another repository is found by its address, and a task in whatever stage it is', async () => {
  const { check, library } = await machine();
  const links = [
    `example/library:${TASK}`,
    'example/library:docs/guide.md#use',
    'near.md',
  ];
  expect(await check(...links)).toEqual({ broken: [], notChecked: [] });
  const backlog = path.join(library, 'docs/backlog');
  await mkdir(path.join(backlog, 'done'));
  await rename(path.join(backlog, 'inbox', TASK), path.join(backlog, 'done', TASK));
  expect(await check(...links)).toEqual({ broken: [], notChecked: [] });
});

test('what is not there is refused, and what this machine cannot know is only said', async () => {
  const { check } = await machine();
  expect(
    await check(
      'example/library:2026-12-31-nowhere.md',
      'example/library:docs/nowhere.md',
      'example/library:../shop/docs/near.md',
      `example/library:docs/backlog/inbox/${TASK}`,
      'example/elsewhere:docs/guide.md',
      'nowhere.md',
    ),
  ).toEqual({
    broken: [
      'example/library:2026-12-31-nowhere.md: broken link: example/library has no such document',
      'example/library:docs/nowhere.md: broken link: example/library has no such document',
      'example/library:../shop/docs/near.md: broken link: example/library has no such document',
      `example/library:docs/backlog/inbox/${TASK}: A reference names a file, never a stage: write ${TASK}`,
      'nowhere.md: broken local link: target does not exist',
    ],
    notChecked: [
      'example/elsewhere:docs/guide.md: not checked: this machine has no example/elsewhere',
    ],
  });
});
