import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';

const roots = temporaryRoots({ lifetime: 'file' });

/**
 * An environment whose owner file names `timeZone`, for a writer whose document declares none.
 *
 * A test never reads the owner file of the machine it runs on: the gate account runs with a
 * temporary `HOME`, and a developer's own file would make a stamp depend on where its owner lives.
 */
export async function ownerEnvironment(
  timeZone = 'Asia/Novosibirsk',
): Promise<{ XDG_CONFIG_HOME: string }> {
  const config = await roots('owner-config-');
  await mkdir(path.join(config, 'devkit'));
  await writeFile(
    path.join(config, 'devkit', 'owner.json'),
    JSON.stringify({ schema: 'devkit-owner/v1', timeZone }),
  );
  return { XDG_CONFIG_HOME: config };
}
