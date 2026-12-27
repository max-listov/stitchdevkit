import { sha256Hex } from '../../../../src/canonical-json.ts';
import { writeFileExactMode } from '../../../../src/exact-mode-file.ts';
import { appIconBytes } from './app-icon-bytes.ts';

/** Stable SHA-256 digest of the shipped `AppIcon.icns` bytes. */
export function appIconDigest(): string {
  return sha256Hex(appIconBytes());
}

/** Writes `AppIcon.icns` with mode 0644 and returns its SHA-256 digest. */
export async function writeAppIconIcns(destinationPath: string): Promise<string> {
  const bytes = appIconBytes();
  await writeFileExactMode(destinationPath, bytes, { mode: 0o644 });
  return sha256Hex(bytes);
}
