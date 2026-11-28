import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest, Sha256HexSchema } from '../../../src/index.ts';
import {
  type ManagedApplicationRuntimeDeclaration,
  ManagedApplicationRuntimeDeclarationSchema,
} from '../contract/managed-application-runtime.ts';

/**
 * What the check proved about the declaration in `project-config.ts`. Nothing of it is stored:
 * the declaration is the one statement of the runtime, and the engine derives its JSON and its digest
 * when the release is made.
 */
const ManagedApplicationRuntimeCheckSchema = z.strictObject({
  schema: z.literal('managed-application-runtime-check/v1'),
  declarationSha256: Sha256HexSchema,
  applicationId: z.string().regex(/^[a-z0-9-]+$/),
  componentId: z.string().regex(/^[a-z0-9-]+$/),
  runtimeMode: z.enum(['pm2', 'systemd']),
  verifiedScripts: z.array(z.string().min(1)).length(4),
  rollback: z.literal('previous-immutable-release'),
});
export type ManagedApplicationRuntimeCheck = z.infer<
  typeof ManagedApplicationRuntimeCheckSchema
>;

const PackageFileSchema = z
  .object({
    scripts: z.record(z.string(), z.string()).default({}),
  })
  .loose();

/** The Bun lock and the four scripts the declaration names exist; no file is written. */
export async function checkManagedApplicationRuntime(input: {
  projectRoot: string;
  declaration: ManagedApplicationRuntimeDeclaration;
}): Promise<ManagedApplicationRuntimeCheck> {
  const projectRoot = path.resolve(input.projectRoot);
  const declaration = ManagedApplicationRuntimeDeclarationSchema.parse(input.declaration);
  await stat(path.join(projectRoot, 'bun.lock'));
  const packageFile = path.join(projectRoot, declaration.packageRoot, 'package.json');
  const packageJson = PackageFileSchema.parse(
    JSON.parse(await readFile(packageFile, 'utf8')),
  );
  const scripts = [
    declaration.scripts.check,
    declaration.scripts.test,
    declaration.scripts.lifecycle,
    declaration.scripts.build,
  ];
  for (const script of scripts) {
    if (!packageJson.scripts[script]) {
      throw new Error(`Managed application runtime package script is missing: ${script}`);
    }
  }
  return ManagedApplicationRuntimeCheckSchema.parse({
    schema: 'managed-application-runtime-check/v1',
    declarationSha256: canonicalDigest(declaration),
    applicationId: declaration.applicationId,
    componentId: declaration.componentId,
    runtimeMode: declaration.runtime.mode,
    verifiedScripts: [...scripts].sort(),
    rollback: 'previous-immutable-release',
  });
}
