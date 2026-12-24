import path from 'node:path';
import { type AppIconBuild, appIconIcns } from '../../../../src/package-app-icon.ts';

/** A checkout is a working tree. The packer replaces this module, and a release says `release`. */
export const APP_ICON_BUILD: AppIconBuild = 'tree';

/** `AppIcon.icns` of a checkout, from its pictures. The packer replaces this module with the bytes. */
export function appIconBytes(): Buffer {
  return appIconIcns(path.join(import.meta.dir, 'app-icon', APP_ICON_BUILD));
}
