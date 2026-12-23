import { readFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const BUNDLE_SOURCE = 'release/src/host-apps/macos-bundle';

/** The PNG-bearing chunks of an Apple ICNS container; each is `<pixels>.png` of the artwork. */
const ICNS_CHUNKS: ReadonlyArray<{ type: string; pixels: number }> = [
  { type: 'ic11', pixels: 32 },
  { type: 'ic12', pixels: 64 },
  { type: 'ic07', pixels: 128 },
  { type: 'ic08', pixels: 256 },
  { type: 'ic09', pixels: 512 },
];

function icnsChunk(type: string, content: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(type, 0, 'ascii');
  header.writeUInt32BE(content.length + 8, 4);
  return Buffer.concat([header, content]);
}

/** `AppIcon.icns` from the PNG pictures of one directory; the same pictures give the same bytes. */
export function appIconIcns(pictures: string): Buffer {
  return icnsChunk(
    'icns',
    Buffer.concat(
      ICNS_CHUNKS.map(({ type, pixels }) =>
        icnsChunk(type, readFileSync(path.join(pictures, `${pixels}.png`))),
      ),
    ),
  );
}

/**
 * Puts the icon into the packed module in place of the pictures it reads in a checkout. The bundle
 * is also built from a compiled binary and from a consumer's own bundle, where no file of the
 * package exists, and a module is there in all of them.
 */
export async function embedAppIcon(staged: string): Promise<void> {
  const directory = path.join(staged, BUNDLE_SOURCE);
  const pictures = path.join(directory, 'app-icon');
  const module = path.join(directory, 'app-icon-bytes.js');
  if (!(await readFile(module, 'utf8')).includes('appIconBytes'))
    throw new Error(`app-icon-module-unknown: ${module} does not export appIconBytes`);
  const encoded = appIconIcns(pictures).toString('base64');
  await writeFile(
    module,
    `export function appIconBytes() {\n  return Buffer.from('${encoded}', 'base64');\n}\n`,
  );
  await rm(pictures, { recursive: true });
}
