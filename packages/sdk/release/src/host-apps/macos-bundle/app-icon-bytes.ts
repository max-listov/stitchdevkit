import path from 'node:path';
import { appIconIcns } from '../../../../src/package-app-icon.ts';

/** `AppIcon.icns` of a checkout, from its pictures. The packer replaces this module with the bytes. */
export function appIconBytes(): Buffer {
  return appIconIcns(path.join(import.meta.dir, 'app-icon'));
}
