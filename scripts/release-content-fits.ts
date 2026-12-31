import path from 'node:path';
import { z } from 'zod';
import { buildReleaseUnitContent } from '../packages/sdk/release/src/release/content-bounds.ts';
import {
  RELEASE_CONTENT_MAX_BYTES,
  RELEASE_NOTES_MAX_CHARS,
} from '../packages/sdk/release/src/release/content-contract.ts';
import { ReleaseUnitSchema } from '../packages/sdk/release/src/release/unit-contract.ts';

/**
 * Whether the notes of a version fit the record every release keeps, asked while they are written.
 *
 * The release asked it first, after a whole gate had proved the tree: a section of 46 000 characters was
 * refused before the first stage, and shortening it owed the tree another gate. Every unit of the repository
 * carries its own copy of the section, so two units have half the room.
 */
const ManifestSchema = z.object({
  releaseUnits: z.array(ReleaseUnitSchema).optional(),
});

/** What the record leaves for the names, digests and addresses around the units. */
const AROUND_THE_UNITS_BYTES = 512;

export async function releaseContentTooLong(
  root: string,
  version: string,
): Promise<string | null> {
  const read = (file: string): Promise<string> => Bun.file(path.join(root, file)).text();
  const { releaseUnits = [] } = ManifestSchema.parse(
    JSON.parse(await read('package.json')),
  );
  const units = await Promise.all(
    releaseUnits.map(async (unit) =>
      buildReleaseUnitContent({
        unit,
        version,
        manifestText: await read(unit.manifest),
        changelogText: await read(unit.changelog),
      }),
    ),
  );
  for (const { unit, notes } of units)
    if (notes.status === 'declared' && notes.text.length > RELEASE_NOTES_MAX_CHARS)
      return `${unit.changelog}: ${notes.text.length} characters, and the record of a release takes ${RELEASE_NOTES_MAX_CHARS}`;
  const bytes =
    Buffer.byteLength(JSON.stringify(units)) +
    (units.length === 0 ? 0 : AROUND_THE_UNITS_BYTES);
  return bytes <= RELEASE_CONTENT_MAX_BYTES
    ? null
    : `${bytes} bytes for ${units.length} release unit(s), and the record of a release takes ${RELEASE_CONTENT_MAX_BYTES}`;
}
