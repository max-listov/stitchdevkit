import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CodedError } from '../../src/coded-error.ts';
import { isMissing } from '../../src/fs-presence.ts';
import type { GoverningPassport } from './document-passport.ts';
import { timeZoneProblem } from './document-time.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

/**
 * Which zone a document's stamps are written in, and who said so.
 *
 * The zone is a fact about whoever writes the corpus, not about this tool: compiled in, every move of
 * the owner is a release and every other owner stamps somebody else's city from the first day. So it
 * is read from two declarations, the repository's first:
 *
 * 1. `rules.documentTimeZone` in the passport that governs the document, for a corpus that keeps a
 *    convention of its own rather than the place of whoever writes it;
 * 2. the owner file, one per user account (`$XDG_CONFIG_HOME/devkit/owner.json`, else
 *    `$HOME/.config/devkit/owner.json`), so a move is one edit and no repository changes.
 *
 * Neither declared, the stamp is in the zone of the system it runs on, as any program's clock is,
 * and its line says so: a server that lives in UTC stamps in UTC until its account is given an owner
 * file. A declared value this runtime cannot read is refused where it is declared and never falls
 * through to the next source: falling through would stamp the owner's zone into exactly the
 * repository that declared its own. The passport refuses its own unreadable zone when it is read
 * (`PassportSchema`); the owner file is judged here.
 */

/** The passport field a repository pins its stamp zone with. */
export const DOCUMENT_TIME_ZONE_FIELD = 'rules.documentTimeZone';

const OWNER_FILE_SCHEMA = 'devkit-owner/v1';
const OWNER_FILE_EXAMPLE = `{"schema":"${OWNER_FILE_SCHEMA}","timeZone":"<IANA zone>"}`;
const OWNER_FILE_PLACES =
  '$XDG_CONFIG_HOME/devkit/owner.json or $HOME/.config/devkit/owner.json';

/**
 * The shape of the owner file.
 *
 * Loose: one file per account is read by every DevKit version installed in that account's
 * repositories at once, so a field a newer version adds must not refuse the file for an older one.
 */
export const OwnerFileSchema = z.looseObject({
  schema: z.literal(OWNER_FILE_SCHEMA),
  timeZone: z.string().min(1),
  /** What the tasks call this person: a task may not wait for one of these to look at it. */
  names: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
});
export type OwnerFile = z.infer<typeof OwnerFileSchema>;

/**
 * The environment names the owner file is found by, as the caller's process holds them; `null`
 * when the caller has no owner file to offer and the repository's declaration or the system decides.
 */
export type StampEnvironment = Readonly<Record<string, string | undefined>> | null;

/** The zone a stamp is written in, with the declaration it was read from. */
export type StampZone = {
  zone: string;
  source:
    | { kind: 'passport'; file: string; field: typeof DOCUMENT_TIME_ZONE_FIELD }
    | { kind: 'owner-file'; file: string }
    /** `ownerFile` is the place that was looked at and held nothing, or `null` when none was named. */
    | { kind: 'system'; ownerFile: string | null };
};

/**
 * Where the owner file is for this environment, or `null` when the environment names no home.
 *
 * A relative `XDG_CONFIG_HOME` is not a configuration directory by the XDG specification and is
 * passed over, as an empty one is. The place is the same on every platform: the file is a user's
 * configuration, not the state of a node.
 */
// program-folder: the file of a person, read by other programs too, under the home of the one who stamps.
export function ownerFilePath(environment: StampEnvironment): string | null {
  const xdg = environment?.XDG_CONFIG_HOME;
  if (xdg !== undefined && path.isAbsolute(xdg))
    return path.join(xdg, 'devkit', 'owner.json');
  const home = environment?.HOME;
  if (home === undefined || !path.isAbsolute(home)) return null;
  return path.join(home, '.config', 'devkit', 'owner.json');
}

export type OwnerFileErrorCode =
  'owner-file-missing' | 'owner-file-unreadable' | 'owner-file-invalid';

/** Typed refusal from strict owner-file reading (`readOwnerFile`) with the resolved path and cause. */
export class OwnerFileError extends CodedError<OwnerFileErrorCode> {
  readonly file: string | null;

  constructor(
    code: OwnerFileErrorCode,
    file: string | null,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(code, message, options);
    this.name = 'OwnerFileError';
    this.file = file;
  }
}

/** Validated owner file together with the exact path it was read from. */
export interface ResolvedOwnerFile {
  readonly file: string;
  readonly timeZone: string;
  readonly owner: OwnerFile;
}

/**
 * Strictly reads and validates the account owner file (`$XDG_CONFIG_HOME/devkit/owner.json`,
 * else `$HOME/.config/devkit/owner.json`) without falling back to the system time zone.
 *
 * Refuses with `OwnerFileError` naming the exact path and reason when the environment names
 * no home, the file is missing or unreadable, the text is not valid JSON, the payload fails
 * `OwnerFileSchema`, or `timeZone` is not a valid IANA zone in this runtime.
 */
export async function readOwnerFile(
  environment: StampEnvironment,
): Promise<ResolvedOwnerFile> {
  const file = ownerFilePath(environment);
  if (file === null) {
    throw new OwnerFileError(
      'owner-file-missing',
      null,
      `owner-file-missing: no owner file path in environment (set ${OWNER_FILE_PLACES}); expected ${OWNER_FILE_EXAMPLE}`,
    );
  }
  const text = await readOwnerText(file);
  if (text === null) {
    throw new OwnerFileError(
      'owner-file-missing',
      file,
      `owner-file-missing: ${file}: file does not exist; write ${OWNER_FILE_EXAMPLE} to ${file}`,
    );
  }
  const owner = parseOwnerFileText(file, text);
  return { file, timeZone: owner.timeZone, owner };
}

/** What the owner is called, or nothing when no owner file says it. */
export async function ownerNames(environment: StampEnvironment): Promise<string[]> {
  const file = ownerFilePath(environment);
  const text = file === null ? null : await readOwnerText(file);
  return file === null || text === null
    ? []
    : (parseOwnerFileText(file, text).names ?? []);
}

/**
 * The zone `file` is stamped in: its repository's declaration, else its owner's, else the system's.
 *
 * Given the passport the caller has already read for the same document, so one write reads the
 * declaration once.
 */
export async function resolveDocumentStampZone(input: {
  file: string;
  governing: GoverningPassport;
  environment: StampEnvironment;
  /** The zone of the process, unless the caller states it; a test of the fallback does. */
  systemTimeZone?: string;
}): Promise<StampZone> {
  const { file, governing } = input;
  const declared = governing?.passport.rules?.documentTimeZone;
  if (governing !== null && declared !== undefined) {
    const passport = path.join(governing.directory, PASSPORT_FILE);
    /* The passport was read as a catalog reads it, which leaves the zone to whoever stamps by it. */
    const unreadable = timeZoneProblem(declared);
    if (unreadable !== null)
      throw new Error(
        `document-stamp-zone-unreadable: ${passport}: ${DOCUMENT_TIME_ZONE_FIELD}: ${unreadable}`,
      );
    return {
      zone: declared,
      source: { kind: 'passport', file: passport, field: DOCUMENT_TIME_ZONE_FIELD },
    };
  }
  const owner = ownerFilePath(input.environment);
  const text = owner === null ? null : await readOwnerText(owner);
  if (owner !== null && text !== null)
    return {
      zone: parseOwnerFileText(owner, text).timeZone,
      source: { kind: 'owner-file', file: owner },
    };
  const system = input.systemTimeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const problem = system === '' ? 'the system names no zone' : timeZoneProblem(system);
  if (problem === null)
    return { zone: system, source: { kind: 'system', ownerFile: owner } };
  throw new Error(
    `document-stamp-zone-undeclared: no zone for ${file} (${problem}). Declare ${DOCUMENT_TIME_ZONE_FIELD} in ` +
      `${governing === null ? `a ${PASSPORT_FILE} above the document` : path.join(governing.directory, PASSPORT_FILE)}, ` +
      `or write ${OWNER_FILE_EXAMPLE} to ${owner ?? `${OWNER_FILE_PLACES} (this environment names neither)`}.`,
  );
}

/** The owner file's text, `null` when there is none, and a named refusal when it cannot be read. */
async function readOwnerText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw new OwnerFileError(
      'owner-file-unreadable',
      file,
      `document-stamp-owner-file-invalid: ${file}: cannot be read (${String(error)})`,
      { cause: error },
    );
  }
}

function parseOwnerFileText(file: string, text: string): OwnerFile {
  let written: unknown;
  try {
    written = JSON.parse(text);
  } catch (error) {
    throw new OwnerFileError(
      'owner-file-invalid',
      file,
      `document-stamp-owner-file-invalid: ${file}: not readable JSON (${String(error)})`,
      { cause: error },
    );
  }
  const parsed = OwnerFileSchema.safeParse(written);
  if (!parsed.success)
    throw new OwnerFileError(
      'owner-file-invalid',
      file,
      `document-stamp-owner-file-invalid: ${file}: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}. Expected ${OWNER_FILE_EXAMPLE}.`,
    );
  const problem = timeZoneProblem(parsed.data.timeZone);
  if (problem !== null)
    throw new OwnerFileError(
      'owner-file-invalid',
      file,
      `document-stamp-owner-file-invalid: ${file}: timeZone ${problem}`,
    );
  return parsed.data;
}

/** How a stamp line names its zone and the declaration it came from. */
export function describeStampZone(stamp: StampZone): string {
  switch (stamp.source.kind) {
    case 'passport':
      return `${stamp.zone} from ${stamp.source.file} ${stamp.source.field}`;
    case 'owner-file':
      return `${stamp.zone} from owner file ${stamp.source.file}`;
    case 'system':
      return `${stamp.zone} from the system (no ${DOCUMENT_TIME_ZONE_FIELD}; ${
        stamp.source.ownerFile === null
          ? 'no owner file named: the environment gives no HOME'
          : `no owner file at ${stamp.source.ownerFile}`
      })`;
  }
}
