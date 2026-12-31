import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { currentProcessEnvironment } from '../../../src/command.ts';

/** The environment with these programs first on the PATH; `folder` is where they are written. */
export async function environmentWithPrograms(
  folder: string,
  programs: Readonly<Record<string, string>>,
  environment: Readonly<Record<string, string>>,
): Promise<Record<string, string>> {
  await mkdir(folder, { recursive: true });
  for (const [name, script] of Object.entries(programs))
    await writeFileAtomic(path.join(folder, name), script, { mode: 0o755 });
  const ambient = environment.PATH ?? currentProcessEnvironment().PATH ?? '/usr/bin:/bin';
  return { PATH: `${folder}:${ambient}` };
}
