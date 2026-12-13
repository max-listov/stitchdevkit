import { writeFileAtomic } from 'stitchkit/files';
import type { DevStandHostDriver } from '../dev-stand/host-driver.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import { existingLaunchdOwner } from '../supervisor/launchd-application.ts';
import { signOwnedLaunchdPlist } from '../supervisor/launchd-signed-launcher.ts';
import { QuickRunRefusal } from './contract.ts';
import { mapLaunchdRefusal } from './observe.ts';
import type { OwnedQuickRunUnitFile } from './ownership.ts';

/**
 * Move an owned quick-run plist that starts its command directly to the signed launcher, keeping
 * every other byte of it. Returns whether the plist changed, so the job must be loaded again.
 */
export async function signQuickRunLaunchd(
  driver: DevStandHostDriver,
  owned: OwnedQuickRunUnitFile,
): Promise<boolean> {
  const read = await readBoundedRegularFileNoFollow(owned.path);
  if (read.status !== 'present')
    throw new QuickRunRefusal(
      'quick-run-ownership-refused',
      read.status === 'refused' ? read.detail : `${owned.path} is gone`,
    );
  let signed: ReturnType<typeof signOwnedLaunchdPlist>;
  try {
    const xml = new TextDecoder().decode(read.bytes);
    signed = signOwnedLaunchdPlist(
      xml,
      'quick-run',
      await existingLaunchdOwner(xml, await driver.signedLaunchdLauncher()),
    );
  } catch (error) {
    mapLaunchdRefusal(error);
  }
  if (signed.status === 'signed') return false;
  await writeFileAtomic(owned.path, signed.contents, {
    mode: 0o600,
    durability: 'directory',
  });
  return true;
}
