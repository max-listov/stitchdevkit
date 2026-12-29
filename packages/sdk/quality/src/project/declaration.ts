import { z } from 'zod';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { stripJsonc } from '../jsonc.ts';
import { type ProjectAbout, ProjectAboutSchema } from '../passport-about-schema.ts';
import { ProjectPresentationSchema } from '../passport-presentation-schema.ts';
import {
  RepositoryIdSchema,
  type RepositoryPolicy,
  RepositoryPolicySchema,
} from '../repository-content-contract.ts';

/*
 * The part of a passport that says whose a checkout is and what its project looks like, read
 * field by field. The repository's own gate judges the whole document (`readPassport`); a program
 * that shows somebody else's checkout must not lose its project over a rule it does not know, so a
 * field this version refuses is a field that was not declared, and the others stand.
 */

const RepositoryReferenceSchema = RepositoryIdSchema.nullable().catch(null);
const PolicySchema = RepositoryPolicySchema.nullable().catch(null);

const ProjectDeclarationSchema = z.object({
  identity: z
    .object({
      repositoryId: RepositoryReferenceSchema,
      project: PassportRepositoryIdentitySchema.shape.project
        .refine((value) => value?.trim() !== '')
        .catch(undefined),
      productName: PassportRepositoryIdentitySchema.shape.productName
        .refine((value) => value?.trim() !== '')
        .catch(undefined),
      role: z.string().min(1).max(64).nullable().catch(null),
      policy: PolicySchema,
    })
    .nullable()
    .catch(null),
  source: z
    .object({ repositoryId: RepositoryReferenceSchema, policy: PolicySchema })
    .nullable()
    .catch(null),
  about: ProjectAboutSchema.nullable().catch(null),
  presentation: ProjectPresentationSchema.nullable().catch(null),
});

/** What a checkout declares about its project; `null` for every field it does not declare. */
export interface ProjectDeclaration {
  readonly repository: string | null;
  readonly project: string | null;
  readonly productName: string | null;
  readonly role: string | null;
  /** The repository this one is the private working half of. */
  readonly source: string | null;
  readonly policy: RepositoryPolicy | null;
  /** What it says of the repository it is the working half of. */
  readonly sourcePolicy: RepositoryPolicy | null;
  readonly about: ProjectAbout | null;
  readonly presentation: z.infer<typeof ProjectPresentationSchema> | null;
}

/** The declaration in a passport's text, or `null` when the text is not a JSON object. */
export function parseProjectDeclaration(text: string): ProjectDeclaration | null {
  let written: unknown;
  try {
    written = JSON.parse(stripJsonc(text));
  } catch {
    // tolerates: a passport that is not JSON; it declares nothing until it is rewritten.
    return null;
  }
  const parsed = ProjectDeclarationSchema.safeParse(written);
  if (!parsed.success) return null;
  const { identity, source, about, presentation } = parsed.data;
  return {
    repository: identity?.repositoryId ?? null,
    project: identity?.project ?? null,
    productName: identity?.productName ?? null,
    role: identity?.role ?? null,
    source: source?.repositoryId ?? null,
    policy: identity?.policy ?? null,
    sourcePolicy: source?.policy ?? null,
    about,
    presentation,
  };
}
