import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readPassport } from '../../packages/sdk/quality/src/passport.ts';
import { isMissing } from '../../packages/sdk/src/fs-presence.ts';

/**
 * Who this publication run belongs to, from the file where this repository
 * already says so.
 *
 * It used to be three string literals, typed twice — here and in the ledger —
 * and `projectId` was `devkit`, which is neither the repository key nor the
 * product this repository declares. A consumer aggregating the fleet's runs saw
 * one project arrive under two names, found no catalogue entry for the
 * publication half, and very nearly wrote the missing name into a hand-kept
 * registry of other people's repositories — the third copy `.passport.json`
 * exists to abolish.
 *
 * `identity.project` is the field, and not `identity.repositoryId`, for a
 * reason that is checkable rather than aesthetic: `ProjectIdSchema` is
 * `/^[a-z0-9-]+$/`, so `acme/devkit` cannot be a `projectId` at all
 * — the slash is refused. The deploy lane of this same project already reports
 * `stitchdevkit`, which is exactly what this repository declares as its
 * product, so deriving it from `identity.project` is what makes the two halves
 * of one project meet in a consumer's feed. A repository key in a publication
 * run would need a field of its own, which is a schema change and a separate
 * decision.
 *
 * The declaration is read rather than passed in, so the next value change is a
 * change to that file and to nothing else.
 */
export async function publicationIdentityFromDeclaration(root: string): Promise<{
  schemaVersion: 1;
  kind: 'publication';
  projectId: string;
  registry: string;
  packageName: string;
}> {
  const resolved = path.resolve(root);
  const declaration = await readPassport(resolved);
  if (declaration === null) {
    throw new Error(
      `${resolved} declares no .passport.json, so a publication run has no project to belong to`,
    );
  }
  const projectId = declaration.identity.project;
  if (projectId === undefined) {
    throw new Error(
      `.passport.json in ${resolved} declares no identity.project, and a publication run is reported under the product rather than under the repository key: a key carries a slash, which a project id may not`,
    );
  }
  return {
    schemaVersion: 1,
    kind: 'publication',
    projectId,
    /*
     * Where this project actually publishes. It does not go to a package
     * registry: the canonical target is the signed internal origin, and the
     * public mirror is a witness. Naming a registry it does not use would be
     * the same lie the publication identity exists to prevent.
     */
    registry: 'internal-origin',
    /* The publication identity belongs to the complete signed suite, under the name its release unit has. */
    packageName: await publicationPackageName(resolved, projectId),
  };
}

const ReleaseUnitsSchema = z.looseObject({
  releaseUnits: z
    .array(z.looseObject({ id: z.string().min(1), kind: z.string() }))
    .default([]),
});

/**
 * The name the whole release is published under: the id of the root manifest's release unit of kind
 * `suite`, and for a repository that declares none, the product it declares itself as. Either way
 * the name is read from a declaration, never typed here.
 */
async function publicationPackageName(root: string, product: string): Promise<string> {
  const text = await readFile(path.join(root, 'package.json'), 'utf8').catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  if (text === null) return product;
  const manifest = ReleaseUnitsSchema.parse(JSON.parse(text));
  return manifest.releaseUnits.find((unit) => unit.kind === 'suite')?.id ?? product;
}
