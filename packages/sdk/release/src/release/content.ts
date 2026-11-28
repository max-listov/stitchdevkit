import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { commandText, GitShaSchema, runFiniteCommand } from '../../../src/index.ts';
import { REPOSITORY_CONTENT_MAX_BYTES } from '../engine/command.ts';
import { ProductVersionSchema, parseProductVersion } from '../product/product-version.ts';
import { readChangelogSections } from './changelog.ts';
import {
  type ReleaseContent,
  type ReleaseContentDeclaration,
  ReleaseContentDeclarationSchema,
  ReleaseContentSchema,
} from './content-contract.ts';
import { ReleaseUnitSchema } from './unit-contract.ts';

const ManifestSchema = z.object({ version: ProductVersionSchema });
const SourceDeclarationSchema = z.object({
  releaseUnits: z.array(ReleaseUnitSchema).min(1).max(32).optional(),
});
const PassportSchema = z.object({
  identity: z.object({ repositoryId: z.string().min(1).max(200) }),
});

export class ReleaseContentSourceUnavailableError extends Error {
  constructor(file: string, detail: string) {
    super(`release-content-source-unavailable: ${file}: ${detail}`);
    this.name = 'ReleaseContentSourceUnavailableError';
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

function fileIdentity(file: string, bytes: string) {
  return {
    path: file,
    sha256: sha256Hex(bytes),
    bytes: Buffer.byteLength(bytes),
  };
}

/** Freeze author-owned units from exact committed bytes, including their notes. */
export async function readReleaseContent(input: {
  repositoryRoot: string;
  sha: string;
  declaration: ReleaseContentDeclaration;
}): Promise<ReleaseContent> {
  const sha = GitShaSchema.parse(input.sha);
  const declaration = ReleaseContentDeclarationSchema.parse(input.declaration);
  const passport = PassportSchema.parse(
    JSON.parse(await sourceFile(input.repositoryRoot, sha, '.passport.json')),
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
      const section = readChangelogSections(changelog).find(
        (entry) => entry.version === version,
      );
      return {
        unit,
        version,
        manifest: fileIdentity(unit.manifest, manifest),
        changelog: fileIdentity(unit.changelog, changelog),
        notes:
          section === undefined
            ? { status: 'not-declared' }
            : section.notes === ''
              ? { status: 'empty' }
              : { status: 'declared', text: section.notes },
      };
    }),
  );
  return ReleaseContentSchema.parse({
    status: 'declared',
    schema: 'release-content/v1',
    repositoryId: passport.identity.repositoryId,
    sha,
    units,
  });
}

/** Root package.json declares the owner's units; the committed passport names its repository. */
export async function readDeclaredReleaseContent(input: {
  repositoryRoot: string;
  sha: string;
}): Promise<ReleaseContent> {
  const source = SourceDeclarationSchema.parse(
    JSON.parse(await sourceFile(input.repositoryRoot, input.sha, 'package.json')),
  );
  if (source.releaseUnits === undefined)
    return { status: 'unavailable', reason: 'release-unit-not-declared' };
  return readReleaseContent({ ...input, declaration: { units: source.releaseUnits } });
}

/** Applications already declare a release unit; their committed passport supplies the same identity. */
export async function readProductReleaseContent(input: {
  repositoryRoot: string;
  sha: string;
  unit: z.infer<typeof ReleaseUnitSchema>;
}): Promise<ReleaseContent> {
  return readReleaseContent({ ...input, declaration: { units: [input.unit] } });
}
