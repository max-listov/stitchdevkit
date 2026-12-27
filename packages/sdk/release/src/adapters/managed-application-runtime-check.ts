import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { managedApplicationGates } from '../contract/managed-application-gates.ts';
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
  runtimeMode: z.literal('systemd'),
  verifiedScripts: z.array(z.string().min(1)).min(2).max(4),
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

/** Every script named here is declared in the package file; refused by the first missing one. */
export async function assertPackageScripts(input: {
  packageFile: string;
  scripts: readonly string[];
}): Promise<void> {
  const packageJson = PackageFileSchema.parse(
    JSON.parse(await readFile(input.packageFile, 'utf8')),
  );
  for (const script of input.scripts)
    if (!packageJson.scripts[script])
      throw new Error(`Managed application runtime package script is missing: ${script}`);
}

/** The Bun lock and the declared scripts exist; no file is written. */
export async function checkManagedApplicationRuntime(input: {
  projectRoot: string;
  declaration: ManagedApplicationRuntimeDeclaration;
}): Promise<ManagedApplicationRuntimeCheck> {
  const projectRoot = path.resolve(input.projectRoot);
  const declaration = ManagedApplicationRuntimeDeclarationSchema.parse(input.declaration);
  await stat(path.join(projectRoot, 'bun.lock'));
  /* The application's gates run in every component model (`managedApplicationGates`); its build
   * is the build of the single component, and of every role that declares none of its own. */
  const scripts = [
    ...managedApplicationGates(declaration).map((gate) => gate.script),
    ...(declaration.scripts.build !== undefined ? [declaration.scripts.build] : []),
  ];
  await assertPackageScripts({
    packageFile: path.join(projectRoot, declaration.packageRoot, 'package.json'),
    scripts,
  });
  return ManagedApplicationRuntimeCheckSchema.parse({
    schema: 'managed-application-runtime-check/v1',
    declarationSha256: canonicalDigest(declaration),
    applicationId: declaration.applicationId,
    componentId: declaration.componentId,
    runtimeMode: 'systemd',
    verifiedScripts: [...scripts].sort(),
    rollback: 'previous-immutable-release',
  });
}
