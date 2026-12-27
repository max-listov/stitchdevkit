import { z } from 'zod';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { REPOSITORY_CONTENT_MAX_BYTES } from '../engine/command.ts';
import { ProductVersionSchema, parseProductVersion } from '../product/product-version.ts';
import {
  buildReleaseUnitContent,
  ReleasePassportIdentitySchema,
} from './content-bounds.ts';
import {
  type ReleaseContent,
  type ReleaseContentDeclaration,
  ReleaseContentDeclarationSchema,
  StrictReleaseContentSchema,
} from './content-contract.ts';
import { ReleaseUnitSchema } from './unit-contract.ts';

const ManifestSchema = z.object({ version: ProductVersionSchema });
const SourceDeclarationSchema = z.object({
  releaseUnits: z.array(ReleaseUnitSchema).min(1).max(32).optional(),
});
const RepositoryIdSchema = PassportRepositoryIdentitySchema.shape.repositoryId.refine(
  (value) => value.trim() === value && value.trim().length > 0,
  { error: 'repositoryId must not be blank or carry leading/trailing whitespace' },
);

export class ReleaseContentSourceUnavailableError extends Error {
  readonly file: string;

  constructor(file: string, detail: string) {
    super(`release-content-source-unavailable: ${file}: ${detail}`);
    this.name = 'ReleaseContentSourceUnavailableError';
    this.file = file;
  }
}

async function sourceFile(root: string, sha: string, file: string): Promise<string> {
  const result = await runFiniteCommand({
    argv: ['git', 'show', `${GitShaSchema.parse(sha)}:${file}`],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    timeoutMs: 8_000,
    output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES } },
  });
  if (result.exitCode !== 0)
    throw new ReleaseContentSourceUnavailableError(
      file,
      commandText(result, 'stderr', { trim: true }),
    );
  return commandText(result, 'stdout', { trim: false });
}

async function gitObjectExists(root: string, objectSpec: string): Promise<boolean> {
  const result = await runFiniteCommand({
    argv: ['git', 'cat-file', '-e', objectSpec],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    timeoutMs: 8_000,
    output: { capture: { maxBytes: 4_096 } },
  });
  return result.exitCode === 0;
}

async function resolveReleaseRepositoryId(
  root: string,
  sha: string,
  declaredRepositoryId?: string,
): Promise<string> {
  const result = await runFiniteCommand({
    argv: ['git', 'show', `${sha}:.passport.json`],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    timeoutMs: 8_000,
    output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES } },
  });
  if (result.exitCode === 0) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(commandText(result, 'stdout', { trim: false }));
    } catch (cause) {
      throw new Error(
        `release-content-passport-invalid: .passport.json at ${sha.slice(0, 12)} is not valid JSON (${cause instanceof Error ? cause.message : String(cause)})`,
        { cause },
      );
    }
    const parsed = ReleasePassportIdentitySchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new Error(
        `release-content-passport-invalid: .passport.json at ${sha.slice(0, 12)} has an invalid identity.repositoryId (${parsed.error.issues.map((issue) => issue.message).join('; ')})`,
      );
    }
    const committedId = parsed.data.identity.repositoryId;
    if (declaredRepositoryId !== undefined && committedId !== declaredRepositoryId) {
      throw new Error(
        `release-content-repository-id-mismatch: .passport.json declares ${committedId}, expected ${declaredRepositoryId}`,
      );
    }
    return committedId;
  }
  const detail = commandText(result, 'stderr', { trim: true });
  if (declaredRepositoryId === undefined) {
    throw new ReleaseContentSourceUnavailableError('.passport.json', detail);
  }
  if (
    !(await gitObjectExists(root, `${sha}^{commit}`)) ||
    (await gitObjectExists(root, `${sha}:.passport.json`))
  ) {
    throw new ReleaseContentSourceUnavailableError('.passport.json', detail);
  }
  return declaredRepositoryId;
}

/** Freeze author-owned units from exact committed bytes, including their notes. */
export async function readReleaseContent(input: {
  repositoryRoot: string;
  sha: string;
  declaration: ReleaseContentDeclaration;
  /** Optional `owner/repo` identity for public source checkouts without `.passport.json`. */
  repositoryId?: string;
}): Promise<ReleaseContent> {
  const sha = GitShaSchema.parse(input.sha);
  const declaration = ReleaseContentDeclarationSchema.parse(input.declaration);
  const declaredRepositoryId =
    input.repositoryId === undefined
      ? undefined
      : RepositoryIdSchema.parse(input.repositoryId);
  const repositoryId = await resolveReleaseRepositoryId(
    input.repositoryRoot,
    sha,
    declaredRepositoryId,
  );
  const units = await Promise.all(
    declaration.units.map(async (unit) => {
      const [manifest, changelog] = await Promise.all([
        sourceFile(input.repositoryRoot, sha, unit.manifest),
        sourceFile(input.repositoryRoot, sha, unit.changelog),
      ]);
      const { version } = ManifestSchema.parse(JSON.parse(manifest));
      parseProductVersion(version, unit.versionStrategy);
      for (const member of unit.members) {
        const value = ManifestSchema.parse(
          JSON.parse(await sourceFile(input.repositoryRoot, sha, member)),
        );
        if (value.version !== version)
          throw new Error(`release-content-lockstep-mismatch: ${member}`);
      }
      return buildReleaseUnitContent({
        unit,
        version,
        manifestText: manifest,
        changelogText: changelog,
      });
    }),
  );
  return StrictReleaseContentSchema.parse({
    status: 'declared',
    schema: 'release-content/v1',
    repositoryId,
    sha,
    units,
  });
}

/** Root package.json declares the owner's units; `.passport.json` or explicit `repositoryId` names its repository. */
export async function readDeclaredReleaseContent(input: {
  repositoryRoot: string;
  sha: string;
  /** Optional `owner/repo` identity for public source checkouts without `.passport.json`. */
  repositoryId?: string;
}): Promise<ReleaseContent> {
  const source = SourceDeclarationSchema.parse(
    JSON.parse(await sourceFile(input.repositoryRoot, input.sha, 'package.json')),
  );
  if (source.releaseUnits === undefined)
    return { status: 'unavailable', reason: 'release-unit-not-declared' };
  return readReleaseContent({ ...input, declaration: { units: source.releaseUnits } });
}

/** Applications already declare a release unit; `.passport.json` or explicit `repositoryId` supplies the same identity. */
export async function readProductReleaseContent(input: {
  repositoryRoot: string;
  sha: string;
  unit: z.infer<typeof ReleaseUnitSchema>;
  /** Optional `owner/repo` identity for source checkouts without `.passport.json`. */
  repositoryId?: string;
}): Promise<ReleaseContent> {
  return readReleaseContent({ ...input, declaration: { units: [input.unit] } });
}
