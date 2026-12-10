import { ReleaseRefusal } from '../contract/release-refusal.ts';

/** What an earlier DevKit exported to read a release profile; none of it exists any more. */
const RELEASE_PROFILE_EXPORTS: ReadonlySet<string> = new Set([
  'loadReleaseProfile',
  'resolveReleaseProfilePath',
  'getActiveReleaseProfileContext',
  'setActiveReleaseProfileContext',
  'withReleaseProfileContext',
  'releaseProfileEnvVarName',
  'ReleaseDeployProfileSchema',
  'ReleaseDeployProfile',
  'ReleaseProfileError',
]);

/* A named import from the package or one of its subpaths: `import { a, type B, c as d } from 'stitchdevkit/…'`. */
const NAMED_IMPORT_FROM_DEVKIT =
  /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]stitchdevkit(?:\/[^'"]*)?['"]/gu;

function importedNames(source: string): string[] {
  const names: string[] = [];
  for (const statement of source.matchAll(NAMED_IMPORT_FROM_DEVKIT))
    for (const specifier of (statement[1] ?? '').split(',')) {
      const [name] = specifier
        .trim()
        .replace(/^type\s+/u, '')
        .split(/\s+as\s+/u);
      if (name) names.push(name.trim());
    }
  return names;
}

/**
 * The refusal for a declaration whose source still imports the release profile reader, read before
 * the declaration is loaded; `null` for any other. The names are not exported any more, so loading
 * it would fail with the loader's word for one missing export; this says instead where everything
 * the profile held went. It reads the declaration's own source, never the text of an error.
 */
export function releaseProfileImportRefusal(source: string): ReleaseRefusal | null {
  const name = importedNames(source).find((imported) =>
    RELEASE_PROFILE_EXPORTS.has(imported),
  );
  if (name === undefined) return null;
  return new ReleaseRefusal(
    'release-profile-removed',
    `the declaration imports ${name}, which read a release profile, and release profiles are gone: delete the profile file, the import and the call. The environment is the declaration's deployment.environment (a second environment is a second declaration); the node is bound once with devkit bind <environment> --node <ssh alias> and answers its roots and environment file itself; the node issues each role its port; the public domain is the passport's; the Bun executable is the role's interpreter; the resource budget is the application's resourceBudget (budget in defineApp).`,
  );
}
