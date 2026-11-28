import path from 'node:path';
import { statOrNull } from '../../src/fs-presence.ts';
import { readPassport } from './passport.ts';
import { PASSPORT_FILE, type Passport } from './passport-schema.ts';

/** The passport that governs a document and the directory it is declared in, or `null` for none. */
export type GoverningPassport = { directory: string; passport: Passport } | null;

/** The declaration that governs a document, with the directory it is declared in. */
export async function documentPassportAt(from: string): Promise<GoverningPassport> {
  let directory = path.dirname(path.resolve(from));
  for (;;) {
    const candidate = path.join(directory, PASSPORT_FILE);
    if ((await statOrNull(candidate)) !== null) {
      const passport = await readPassport(directory);
      if (passport !== null) return { directory, passport };
      break;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}
