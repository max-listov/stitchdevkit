import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/** A staged node root holding `profile` as its apps profile, or no profile at all for `null`; the file's path. */
export async function stagedProfile(
  profile: Record<string, unknown> | null,
): Promise<string> {
  const nodeRoot = await tempRoot('devkit-run-envelope-node-');
  const profileFile = path.join(nodeRoot, 'etc/stitchdevkit/apps-profile.json');
  if (profile) {
    await mkdir(path.dirname(profileFile), { recursive: true });
    await writeFile(profileFile, `${JSON.stringify(profile)}\n`);
  }
  return profileFile;
}

/** The smallest profile every engine parses; a test puts its run policy beside it. */
export const baseProfile = {
  schema: 'host-apps-profile/v1',
  mode: 'systemd',
  nodeId: 'test-node',
  environment: 'production',
  stateRoot: '/var/lib/stitchdevkit/apps',
};
