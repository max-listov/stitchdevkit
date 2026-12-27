import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  assertPackageScripts,
  checkManagedApplicationRuntime,
  type ManagedApplicationRuntimeCheck,
} from '../adapters/managed-application-runtime-check.ts';
import type { ManagedApplicationRelease } from './managed-application-release.ts';
import { hasPerRoleComponents } from './managed-application-role-components.ts';

/** Adoption is a check: the scripts and the lock the declaration names are there. Nothing is written. */
export async function adoptManagedApplicationRelease(input: {
  release: ManagedApplicationRelease;
  projectRoot: string;
}): Promise<ManagedApplicationRuntimeCheck> {
  const declaration = input.release.project.managedApplicationRuntime;
  if (!declaration) throw new Error('Managed application declaration is missing');
  const rootPackageRoot = input.release.declaration.packageRoot;
  const perRole = hasPerRoleComponents(input.release.declaration.roles);
  const { build: _applicationBuild, ...rootScriptsWithoutBuild } = declaration.scripts;
  const rootDeclaration = {
    ...declaration,
    packageRoot: rootPackageRoot,
    ...(perRole ? { scripts: rootScriptsWithoutBuild } : {}),
  };
  const checked = await checkManagedApplicationRuntime({
    projectRoot: input.projectRoot,
    declaration: rootDeclaration,
  });
  const check =
    declaration.packageRoot === rootPackageRoot && !perRole
      ? checked
      : { ...checked, declarationSha256: canonicalDigest(declaration) };
  for (const part of input.release.declaration.parts ?? [])
    await assertPackageScripts({
      packageFile: path.join(
        path.resolve(input.projectRoot),
        part.packageRoot ?? rootPackageRoot,
        'package.json',
      ),
      scripts: [part.scripts.build, part.scripts.check, part.scripts.test].filter(
        (script): script is string => script !== undefined,
      ),
    });
  for (const role of input.release.declaration.roles) {
    const roleBuildScript = perRole
      ? (role.scripts?.build ?? input.release.declaration.scripts.build)
      : role.scripts?.build;
    const roleScripts = [roleBuildScript, role.scripts?.check, role.scripts?.test].filter(
      (script): script is string => script !== undefined,
    );
    if (roleScripts.length === 0) continue;
    await assertPackageScripts({
      packageFile: path.join(
        path.resolve(input.projectRoot),
        role.packageRoot ?? rootPackageRoot,
        'package.json',
      ),
      scripts: roleScripts,
    });
  }
  for (const gate of input.release.declaration.universalGates ?? []) {
    await assertPackageScripts({
      packageFile: path.join(
        path.resolve(input.projectRoot),
        gate.packageRoot ?? rootPackageRoot,
        'package.json',
      ),
      scripts: [gate.script],
    });
  }
  return check;
}
