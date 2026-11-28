import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { readTextOrNull } from '../../src/fs-presence.ts';
import { stripJsonc } from './jsonc.ts';
import { validateProjectPresentationAsset } from './passport-presentation.ts';
import {
  assertRepositoryIdentity,
  verifyRepositoryIdentity,
} from './passport-repository-verification.ts';
import {
  PASSPORT_FILE,
  type Passport,
  PassportCatalogSchema,
  PassportSchema,
  RENAMED_PASSPORT_FILES,
  SUPERSEDED_PASSPORT_FILES,
} from './passport-schema.ts';

/**
 * Which superseded names a repository still carries.
 *
 * Presence is asked of the filesystem rather than of a successful read: an
 * unreadable-but-present file — a directory of that name, a permission error — is
 * still there, and reading it as "no file" would hand the repository defaults
 * instead of the refusal it needs.
 */
function supersededPresent(root: string): readonly string[] {
  return SUPERSEDED_PASSPORT_FILES.filter((name) => existsSync(path.join(root, name)));
}

/**
 * Read the declaration, or nothing when a repository makes none.
 *
 * Three things are refused rather than ignored, and all three for one reason: a
 * reader that answers "this repository declares nothing" makes its caller apply
 * defaults and report green, and green under the caller's defaults reads exactly
 * like green by the rules that apply.
 *
 * A malformed declaration is refused — falling back to defaults would put a
 * repository back in the state this file exists to leave, while looking
 * configured. A version this package does not know is refused by name rather
 * than parsed into whatever happens to match. And a repository still carrying
 * only a superseded name is refused with the name to write, because that is the
 * one case where the file is present, the rules are real, and silence would
 * discard them.
 */
export function supersededRefusal(input: {
  root: string;
  superseded: readonly string[];
  /** Whether the passport is there too, which is a different mistake. */
  passport?: boolean;
}): string {
  /*
   * A leftover beside a written passport was silently ignored, because the old
   * names were only looked for when the passport was missing. So a repository could
   * hold two documents about itself, one of them read and one of them not, and the
   * only way to find out which was to read this package's source — measured in this
   * suite's own private workspace, where the passport arrived without the layout
   * section the old file still carried. Silence is the dangerous answer here for
   * exactly the reason it is below: the fields the stale file declares look
   * declared and are not.
   */
  if (input.passport)
    return [
      `${input.root} states itself twice: ${PASSPORT_FILE} and ${input.superseded.join(' and ')}.`,
      `Only ${PASSPORT_FILE} is read. Move anything the old file still declares — layout roots, surfaces, rules — into it, then delete the old file.`,
      'Left in place it reads as configuration and is not, which is the state this refusal exists to end.',
    ].join('\n');
  const renamedOnly = input.superseded.every((name) =>
    RENAMED_PASSPORT_FILES.includes(name),
  );
  /*
   * A file that only changed its name owes one command, not a mapping. Told to
   * redistribute fields that are already where they belong, a reader edits a
   * correct document — and the fleet this refusal is written for holds around forty
   * of them, on three machines, none of which a single commit can reach.
   */
  if (renamedOnly)
    return [
      `${input.superseded.join(' and ')} in ${input.root} ${input.superseded.length > 1 ? 'are' : 'is'} no longer read: the document is now ${PASSPORT_FILE}.`,
      'Nothing inside it changes. Rename it, in this repository:',
      `  devkit-quality passport --migrate ${input.root}`,
      'The command refuses rather than guesses when both names are present, and reads the result back before it reports.',
    ].join('\n');
  return [
    `${input.superseded.join(' and ')} in ${input.root} ${input.superseded.length > 1 ? 'are' : 'is'} no longer read.`,
    `One repository states itself once. Write ${PASSPORT_FILE} with "schemaVersion": 1, then move:`,
    '  repositoryKey and repositoryContent.repositoryId -> identity.repositoryId',
    '  repositoryContent.policy -> identity.policy; identity.role is derived and must be removed',
    '  documentationRoots, backlogRoots, surfaces -> layout',
    '  requiredFields, requiredParticipantRoles, referenceFields, writeStages -> rules',
    '  rules (rule deferrals, each with its reason) -> rules.deferred, boundaries -> rules.boundaries',
    '  registeredKeys is gone: the keys that exist describe other repositories, so the consumer holding that registry passes them.',
    'Then delete the old file.',
  ].join('\n');
}

/**
 * Turn the file's text into a declaration, or refuse by name.
 *
 * What is a valid declaration, and what each refusal says, is decided here once;
 * `readPassport` only fetches the bytes. A repository judges its own document by this.
 */
export function parsePassport(input: { text: string; root: string }): Passport {
  return parseWith(PassportSchema, input);
}

/**
 * The declaration of a repository the reader does not own, for the one collecting them.
 *
 * Refuses everything `parsePassport` refuses except a key under `rules` that this version has not
 * met: the aggregator's release is never the release of the repositories it reads, and a rule key
 * added since is not something it acts on.
 */
export function parsePassportForCatalog(input: { text: string; root: string }): Passport {
  return parseWith(PassportCatalogSchema, input);
}

const SiteNamesSchema = z
  .looseObject({
    domain: z.looseObject({ sites: z.array(z.looseObject({ domain: z.string() })) }),
  })
  .optional();

/** The place a refusal is about, with the domain of the site named when the path points into one. */
function issueLocation(written: unknown, path: readonly PropertyKey[]): string {
  const location = path.join('.') || '<root>';
  const index = path[0] === 'domain' && path[1] === 'sites' ? path[2] : undefined;
  if (typeof index !== 'number') return location;
  const site = SiteNamesSchema.safeParse(written);
  const domain = site.success ? site.data?.domain.sites[index]?.domain : undefined;
  return domain === undefined ? location : `${location} (site ${domain})`;
}

/**
 * The version of the DevKit that read the declaration, for a refusal to name.
 *
 * A repository that declares what a newer contract admits is refused by an older reader, and the
 * reader is often not the repository's own — a catalog that reads every repository with the
 * DevKit it has installed. The refusal then says which version judged it, so the answer
 * "update that reader" can be read off the message instead of guessed.
 */
function readerVersion(): string {
  try {
    const manifest = z.looseObject({ version: z.string().min(1) }).safeParse(
      /* The manifest of the package this module ships in, read without a module that names Node. */
      JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')),
    );
    return manifest.success ? manifest.data.version : 'of an unknown version';
  } catch (error) {
    /* tolerates: a reader with no manifest beside it still refuses; only the version goes unnamed. */
    if (!(error instanceof Error)) throw error;
    return 'of an unknown version';
  }
}

function parseWith(
  schema: typeof PassportSchema | typeof PassportCatalogSchema,
  input: { text: string; root: string },
): Passport {
  let written: unknown;
  try {
    written = JSON.parse(stripJsonc(input.text));
  } catch (error) {
    /*
     * A parse failure used to arrive as a bare `SyntaxError: Unexpected EOF`,
     * naming neither the file nor the repository — which is what a truncated
     * write produces, and what a reader then goes looking for in their own tree.
     */
    throw new Error(
      `${PASSPORT_FILE} in ${input.root} is not readable JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = schema.safeParse(written);
  if (!parsed.success) {
    const version = parsed.error.issues.find(
      (issue) => issue.path.length === 1 && issue.path[0] === 'schemaVersion',
    );
    if (version) {
      /*
       * Missing and wrong are different mistakes, and saying "declares a version
       * this package does not read" about a file declaring none states a fact
       * that is not in it — to a reader who has just written the file by hand
       * from a migration instruction.
       */
      const declared =
        typeof written === 'object' && written !== null && 'schemaVersion' in written;
      throw new Error(
        declared
          ? `${PASSPORT_FILE} in ${input.root} declares a schemaVersion this package does not read. Accepted: 1.`
          : `${PASSPORT_FILE} in ${input.root} declares no schemaVersion. Add "schemaVersion": 1.`,
      );
    }
    throw new Error(
      `${PASSPORT_FILE} in ${input.root} is not a repository declaration: ${parsed.error.issues
        .map((issue) => `${issueLocation(written, issue.path)}: ${issue.message}`)
        .join(
          '; ',
        )} (read by stitchdevkit ${readerVersion()}; a declaration written for a newer contract is read by a reader at least that new)`,
    );
  }
  return parsed.data;
}

export async function readPassport(root: string): Promise<Passport | null> {
  return readPassportWith(root, parsePassport, { asset: 'validated' });
}

/**
 * `readPassport` for the one that collects other repositories' declarations
 * (`parsePassportForCatalog`). It does not open the icon a declaration names: a presentation is
 * visual and takes no part in identity, and a catalog reading a checkout whose icon was missing
 * lost the repository's identity, documentation and backlog roots with it. The catalog judges
 * the bytes itself, where they lie, with `validateProjectPresentationAsset`.
 */
export async function readPassportForCatalog(root: string): Promise<Passport | null> {
  return readPassportWith(root, parsePassportForCatalog, {
    asset: 'left-to-the-catalog',
  });
}

async function readPassportWith(
  root: string,
  parse: (input: { text: string; root: string }) => Passport,
  options: { asset: 'validated' | 'left-to-the-catalog' },
): Promise<Passport | null> {
  const resolved = path.resolve(root);
  const text = await readTextOrNull(path.join(resolved, PASSPORT_FILE));
  const superseded = supersededPresent(resolved);
  if (superseded.length > 0) {
    throw new Error(
      supersededRefusal({ root: resolved, superseded, passport: text !== null }),
    );
  }
  if (text === null) return null;
  const declaration = parse({ text, root: resolved });
  if (options.asset === 'validated')
    await validateProjectPresentationAsset({
      root: resolved,
      presentation: declaration.presentation,
    });
  assertRepositoryIdentity(await verifyRepositoryIdentity(resolved, declaration));
  return declaration;
}
