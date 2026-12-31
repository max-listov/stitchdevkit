import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { runTaskCli } from '../../src/task-cli.ts';
import { ownerEnvironment } from './owner-zone.ts';

const tempRoot = temporaryRoots();
export const owner = await ownerEnvironment();
export const FIRST = 'harness=Claude Code,model=Example 1,address=node:first#aaaa1111';
export const SECOND = 'harness=Codex,model=Example 2,address=node:second#bbbb2222';
export const CLI = path.resolve(import.meta.dir, '../../../release/src/devkit-cli.ts');
const BODY = `## Plan

- [ ] Write the reader.
- [ ] Write the writer.
  - [x] choose the format

## Acceptance

- [ ] Both read one file.
`;

export const RULES = {
  vocabulary: 'en',
  taskBodySince: '2026-01-01 00:00 +00:00',
  taskEvidenceSince: '2026-01-01 00:00 +00:00',
  participantIdentitySince: '2026-01-01 00:00 +00:00',
  participantSessionNameSince: '2026-01-01 00:00 +00:00',
  implementedRoleSince: '2026-01-01 00:00 +00:00',
};

/** A private repository with an empty backlog, and `devkit task` in it. */
export async function taskBacklog(
  policy = 'own-private',
  rules: Readonly<Record<string, unknown>> = RULES,
  environment: Readonly<Record<string, string | undefined>> = owner,
) {
  /* A folder of its own: checkouts of one project that lie side by side are one project. */
  const root = path.join(await tempRoot('task-command-'), 'tasks');
  await mkdir(root);
  await git(root, 'init', '--quiet');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/tasks',
        project: 'example',
        policy,
      },
      rules,
    }),
  );
  const tasks = path.join(root, 'docs/backlog');
  /** Where the runs of these tasks leave their records. */
  const progressRoot = path.join(root, '../run-progress');
  await mkdir(path.join(tasks, 'inbox'), { recursive: true });
  await writeFile(path.join(root, 'body.md'), BODY);
  await git(root, 'add', '--all');
  await commit(root, 'an empty backlog');
  const task = async (as: string | null, ...args: string[]) => {
    const said: string[] = [];
    const exitCode = await runTaskCli([...args, ...(as === null ? [] : ['--as', as])], {
      cwd: root,
      environment,
      out: (line) => said.push(line),
      err: (line) => said.push(line),
      progressRoot,
    });
    return { exitCode, said: said.join('\n') };
  };
  const create = (name: string, category = 'improvement') =>
    task(
      FIRST,
      ...['new', name, '--title', 'Keep one format', '--category', category],
      ...['--description', 'Two readers disagree about a file.', '--priority', 'normal'],
      ...['--text', 'body.md'],
    );
  /** Where the tasks lie, by stage. */
  const places = async () => {
    const found: Record<string, string[]> = {};
    for (const stage of await readdir(tasks)) {
      const names = await readdir(path.join(tasks, stage));
      if (names.length > 0) found[stage] = names.map((name) => name.slice(11));
    }
    return found;
  };
  const read = async (stage: string) => {
    const [name = ''] = await readdir(path.join(tasks, stage));
    return readFile(path.join(tasks, stage, name), 'utf8');
  };
  const checked = () =>
    runProcess([process.execPath, CLI, 'quality', 'backlog'], root, {
      environmentWith: owner,
    });
  return { root, tasks, progressRoot, task, create, places, read, checked };
}
