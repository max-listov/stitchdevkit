import path from 'node:path';
import { z } from 'zod';
import { lstatOrNull, readTextOrNull } from '../../src/fs-presence.ts';
import {
  compareSemanticVersions,
  SemanticVersionSchema,
} from '../../src/semantic-version.ts';
import { documentPassportAt } from './document-passport.ts';

/** The first DevKit that takes `id` in a header: an earlier one refuses it as a field nobody declared. */
const KNOWN_SINCE = '0.338.0';
const PACKAGE = 'stitchdevkit';
/** The module of an installed package that owns the field. */
const OWNER = 'quality/src/document-id-schema.js';

const ManifestSchema = z.object({
  name: z.string().optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

/**
 * Why no document of a repository ever carries a number, or `null` for a private working one. What a client or
 * everybody reads says nothing of our own accounting; such a repository keeps its tasks in a private one beside it.
 * A folder without a passport declares nothing: it is given no numbers, and one that stands there is not refused.
 */
export async function numbersForbiddenBy(root: string): Promise<string | null> {
  const governing = await documentPassportAt(path.join(root, 'document.md'));
  if (governing === null) return null;
  const { policy } = governing.passport.identity;
  return policy === 'own-private'
    ? null
    : `${ONLY_PRIVATE}, and this one says ${policy ?? 'none'}`;
}

const ONLY_PRIVATE =
  'only a private working repository has numbers (`identity.policy` is `own-private`)';

/**
 * Why the documents of a repository get no number, or `null` when they may have one.
 *
 * One that is not a private working repository never gets any. One with a DevKit of its own is judged by that one, and one from before the numbers refuses the field.
 * What is installed answers first; without an installation the declared version does. A repository that declares
 * none is judged by the DevKit of the machine, which is the one that runs here.
 */
export async function documentIdRefusedBy(root: string): Promise<string | null> {
  const forbidden = await numbersForbiddenBy(root);
  if (forbidden !== null) return forbidden;
  if ((await documentPassportAt(path.join(root, 'document.md'))) === null)
    return `${ONLY_PRIVATE}, and this one has no passport`;
  const text = await readTextOrNull(path.join(root, 'package.json'));
  if (text === null) return null;
  const manifest = ManifestSchema.parse(JSON.parse(text));
  const declared =
    manifest.dependencies?.[PACKAGE] ?? manifest.devDependencies?.[PACKAGE];
  if (declared === undefined || declared.startsWith('workspace:')) return null;
  const why = `the repository checks itself with DevKit ${declared}, and the field \`id\` is known since ${KNOWN_SINCE}: update it first`;
  const installed = path.join(root, 'node_modules', PACKAGE);
  if ((await lstatOrNull(path.join(installed, 'package.json'))) !== null)
    return (await lstatOrNull(path.join(installed, OWNER))) === null ? why : null;
  const version = SemanticVersionSchema.safeParse(declared.replace(/^[~^]/, ''));
  return version.success && compareSemanticVersions(version.data, KNOWN_SINCE) >= 0
    ? null
    : why;
}
