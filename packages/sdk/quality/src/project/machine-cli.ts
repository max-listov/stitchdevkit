import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isDirectory } from './file-memory.ts';
import { describeMachineProjects, projectsFolderFile, thisMachine } from './machine.ts';
import { type MachineProjects, MachineProjectsSchema } from './schema.ts';

/** What `devkit projects --json` prints. */
export const MachineProjectsOutputSchema = z.intersection(
  z.object({ schema: z.literal('machine-projects/v1') }),
  MachineProjectsSchema,
);

const USAGE =
  'Usage: devkit projects [--json]\n' +
  '       devkit projects folder <directory>   name the folder this machine keeps its repositories in\n' +
  'Lists every project of that folder. Without a name it is derived from the current directory.';

function describe(answer: Extract<MachineProjects, { status: 'found' }>): string[] {
  const { folder, source, projects, unread } = answer;
  const rows = projects.map(({ project, repository, productName, dir, checkouts }) => [
    project ?? '-',
    productName ?? '-',
    checkouts.length === 0
      ? `${path.relative(folder, dir)} (${repository ?? 'no repository'})`
      : checkouts.map((checkout) => path.relative(folder, checkout.dir)).join(', '),
  ]);
  const cells = [['project', 'name', 'checkouts'], ...rows];
  const width = (column: number) =>
    Math.max(...cells.map((row) => (row[column] ?? '').length));
  return [
    `${folder} (${source === 'declared' ? 'named by the machine' : 'derived from the current directory'}): ${projects.length} project(s)`,
    ...cells.map((row) =>
      row
        .map((cell, column) => cell.padEnd(width(column)))
        .join('  ')
        .trimEnd(),
    ),
    ...unread.map((directory) => `! not looked into: ${directory}`),
  ];
}

/** Name the folder of the repositories, for every tool of the machine. */
async function nameFolder(directory: string, cwd: string): Promise<string> {
  const asked = path.resolve(cwd, directory);
  if (!isDirectory(asked))
    throw new Error(`projects-folder-invalid: ${asked} is no folder`);
  const { home, platform } = thisMachine();
  const folder = await realpath(asked);
  if (platform === 'darwin' && !path.relative(folder, home).startsWith('..'))
    throw new Error(
      `projects-folder-invalid: ${folder} is the home folder or above it; name the folder of the repositories in it`,
    );
  const file = projectsFolderFile();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${folder}\n`, { mode: 0o644 });
  return `${file}: ${folder}`;
}

/** `devkit projects`: the projects of this machine, for a program that cannot import the library. */
export async function runMachineProjectsCli(
  args: readonly string[],
  io: { cwd: string; out: (line: string) => void; err: (line: string) => void },
): Promise<number> {
  const [first, second, ...more] = args;
  if ((first === '--help' || first === '-h') && second === undefined) {
    io.out(USAGE);
    return 0;
  }
  if (first === 'folder' && second !== undefined && more.length === 0) {
    try {
      io.out(await nameFolder(second, io.cwd));
      return 0;
    } catch (error) {
      io.err(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (args.length > 1 || (first !== undefined && first !== '--json')) {
    io.err(USAGE);
    return 64;
  }
  const answer = await describeMachineProjects({ near: [io.cwd] });
  if (first === '--json')
    io.out(JSON.stringify({ schema: 'machine-projects/v1', ...answer }, null, 2));
  else if (answer.status === 'found') for (const line of describe(answer)) io.out(line);
  else io.err(`${answer.reason}: ${answer.detail}`);
  return answer.status === 'found' ? 0 : 1;
}
