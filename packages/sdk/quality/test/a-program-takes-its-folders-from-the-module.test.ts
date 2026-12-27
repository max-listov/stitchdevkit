import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findSemanticFindings } from '../src/semantic-policy.ts';

const tempRoot = temporaryRoots();

async function found(lines: readonly string[]): Promise<number[]> {
  const root = await tempRoot('devkit-program-folder-');
  const target = path.join(root, 'packages/app/src/index.ts');
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{ "name": "@demo/notes" }');
  await writeFile(
    path.join(root, 'packages/app/package.json'),
    '{ "name": "app", "bin": { "notes-agent": "./src/index.ts" } }',
  );
  await writeFile(target, `${lines.join('\n')}\n`);
  return findSemanticFindings([target], { root })
    .filter(({ rule }) => rule === 'program-folder-by-hand')
    .map(({ line }) => line);
}

test('a folder of the program put together by hand is refused, however it is written', async () => {
  expect(
    await found([
      "export const config = join(homedir(), '.config', 'notes');",
      "export const data = path.join(os.homedir(), '.local/share', NAME);",
      'export const state = `${home}/.local/state/${NAME}`;',
      "export const cache = resolve(Bun.env.HOME ?? '/root', '.cache', 'notes');",
      "export const app = join(account.homeDirectory, 'Library', 'Application Support', 'Notes');",
      'export const base = Bun.env.XDG_CONFIG_HOME;',
      "export const other = environment['XDG_STATE_HOME'];",
      "export const machine = '/etc/notes';",
      "export const agent = '/var/lib/notes-agent/state.json';",
    ]),
  ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('other folders pass: programs, services, a project and the system', async () => {
  expect(
    await found([
      "export const command = join(homedir(), '.local', 'bin', 'notes');",
      "export const service = join(home, 'Library', 'LaunchAgents', 'notes.plist');",
      "export const unit = join(home, '.config', 'systemd', 'user', 'notes.service');",
      'export const said = `Read ${name} in ${home}/.config/notes first.`;',
      "export const project = join(root, '.cache', 'notes');",
      "export const nginx = '/etc/nginx/conf.d/notes.conf';",
      "export const text = 'Settings lie in ~/.config/notes.';",
      'export const child = { XDG_CONFIG_HOME: folder };',
      "export const passedOn = ['HOME', 'XDG_CONFIG_HOME'];",
      "export const runtime = Bun.env['XDG_RUNTIME_DIR'];",
    ]),
  ).toEqual([]);
});

test('the folder of another program carries a reason, and a reason that explains nothing is refused', async () => {
  expect(
    await found([
      '// program-folder: the settings of gh, which are not ours.',
      "export const gh = join(homedir(), '.config', 'gh');",
    ]),
  ).toEqual([]);
  expect(
    await found([
      '// program-folder: the settings of gh, which are not ours.',
      'export const gh = folders.config;',
    ]),
  ).toEqual([1]);
});
