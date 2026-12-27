import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { currentProcessEnvironment } from '../../../src/command.ts';

const roots = temporaryRoots();

/** Where this computer keeps its programs. */
export const SYSTEM_PATH = currentProcessEnvironment().PATH ?? '';

/** An empty home folder and a way to run an installer in it. */
export async function installerMachine(environment: Record<string, string> = {}) {
  const root = await roots('installer-home-');
  const home = path.join(root, 'home');
  await mkdir(home);
  const file = (name: string) => path.join(home, name);
  const run = async (args: readonly string[], from = home) => {
    const { exitCode, stdout, stderr } = await runProcess(['/bin/sh', ...args], from, {
      environment: {
        PATH: SYSTEM_PATH,
        HOME: home,
        TMPDIR: root,
        ...environment,
      },
    });
    const last = (text: string) => text.trim().split('\n').at(-1)?.trim() ?? '';
    return { exitCode, stdout, report: last(stdout), reason: last(stderr), stderr };
  };
  return {
    root,
    home,
    file,
    run,
    command: file('.local/bin/demo-tool'),
    read: async (name: string) => (await readFile(file(name), 'utf8')).trim(),
    install: (release: string) =>
      run([path.join(release, 'install.sh'), '--json', '--from', release]),
  };
}
