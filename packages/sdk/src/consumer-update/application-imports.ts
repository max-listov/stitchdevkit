import path from 'node:path';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import {
  resolveConsumerInstallRoots,
  workspaceManifestFiles,
} from '../consumer-install-roots.ts';
import { installedDependency } from '../installed-dependency.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { packageNameOf } from '../package-name.ts';
import { listApplicationFiles, readCandidate } from './consumer-tree.ts';

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const LOADERS: Readonly<Record<string, 'js' | 'jsx' | 'ts' | 'tsx'>> = {
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
};
const DECLARING_SECTIONS: readonly string[] = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];
/** More than this many findings are summarised: the first ones are the edit to make. */
const REPORTED_FINDINGS = 5;

/** A package of the SDK that application code imports where nothing declares it. */
export interface UndeclaredSdkImport {
  /** The manifest of the installation boundary the importing files belong to. */
  boundary: string;
  package: string;
  files: string[];
  /** The version installed where the application resolves it today, when there is one. */
  stood: string | null;
}

export interface ApplicationImportScan {
  undeclared: UndeclaredSdkImport[];
  /** Files whose syntax could not be read, and so were not judged. */
  unjudged: string[];
  /** False when the directory is no Git work tree: there is no application to ask about. */
  judged: boolean;
}

function declaredBy(manifest: unknown): Set<string> {
  const declared = new Set<string>();
  if (typeof manifest !== 'object' || manifest === null) return declared;
  const selfName: unknown = Reflect.get(manifest, 'name');
  if (typeof selfName === 'string' && selfName.length > 0) declared.add(selfName);
  for (const section of DECLARING_SECTIONS) {
    const entries: unknown = Reflect.get(manifest, section);
    if (typeof entries === 'object' && entries !== null)
      for (const name of Object.keys(entries)) declared.add(name);
  }
  return declared;
}

/**
 * The application's own code that imports a package the SDK depends on without declaring it in its
 * installation boundary. Such an import worked only because a package manager happened to hoist the
 * SDK's copy next to the application, so the SDK's pin, not the application's choice, decided its
 * version. Declarations in the boundary or in the workspace root that installs it count; imports
 * erased before run time (`import type`) are not run-time reaches and are not reported.
 */
export async function findUndeclaredSdkImports(input: {
  consumerRoot: string;
  /** The SDK's dependencies by name; only these packages are asked about. */
  sdkDependencies: Readonly<Record<string, string>>;
}): Promise<ApplicationImportScan> {
  const root = path.resolve(input.consumerRoot);
  const names = new Set(Object.keys(input.sdkDependencies));
  const kept = await listApplicationFiles(root);
  if (kept === null) return { undeclared: [], unjudged: [], judged: false };
  const files = kept.filter(
    (file) => SOURCE_FILE.test(file) && !DECLARATION_FILE.test(file),
  );
  const transpilers = new Map<string, Bun.Transpiler>();
  const boundaries = new Map<string, string | null>();
  const nearestManifest = async (directory: string): Promise<string | null> => {
    const known = boundaries.get(directory);
    if (known !== undefined) return known;
    const candidate = path.join(directory, 'package.json');
    const found =
      (await readBoundedRegularFileOrNull(candidate)) !== null
        ? candidate
        : directory === root || path.dirname(directory) === directory
          ? null
          : await nearestManifest(path.dirname(directory));
    boundaries.set(directory, found);
    return found;
  };
  const reaches = new Map<string, { manifest: string; name: string; files: string[] }>();
  const unjudged: string[] = [];
  for (const file of files) {
    const relative = path.relative(root, file).replaceAll('\\', '/');
    const text = await readCandidate(file);
    if (text === null) continue;
    const loader = LOADERS[path.extname(file)];
    if (loader === undefined) continue;
    let transpiler = transpilers.get(loader);
    if (!transpiler) {
      transpiler = new Bun.Transpiler({ loader });
      transpilers.set(loader, transpiler);
    }
    let specifiers: string[];
    try {
      specifiers = transpiler.scanImports(text).map((entry) => entry.path);
    } catch {
      // tolerates: a file that is not valid source is reported as not judged, never as clean or as a finding.
      unjudged.push(relative);
      continue;
    }
    const manifest = await nearestManifest(path.dirname(file));
    if (manifest === null) continue;
    for (const specifier of specifiers) {
      const name = packageNameOf(specifier);
      if (name === null || !names.has(name)) continue;
      const key = `${manifest}\0${name}`;
      const reach = reaches.get(key) ?? { manifest, name, files: [] };
      reach.files.push(relative);
      reaches.set(key, reach);
    }
  }
  const manifests = [...new Set([...reaches.values()].map((reach) => reach.manifest))];
  const installRoots =
    manifests.length === 0
      ? new Map<string, string>()
      : (await resolveConsumerInstallRoots(root, manifests)).packageRoots;
  const declarations = new Map<string, Set<string>>();
  const declarationsOf = async (manifest: string): Promise<Set<string>> => {
    const known = declarations.get(manifest);
    if (known) return known;
    const text = await readBoundedRegularFileOrNull(manifest);
    const declared = declaredBy(text === null ? null : parseJsonOrNull(text));
    declarations.set(manifest, declared);
    return declared;
  };
  const workspacePackages = new Map<string, Set<string>>();
  const workspacePackagesOf = async (installRoot: string): Promise<Set<string>> => {
    const known = workspacePackages.get(installRoot);
    if (known) return known;
    const provided = new Set<string>();
    for (const memberManifest of await workspaceManifestFiles(installRoot)) {
      const text = await readBoundedRegularFileOrNull(memberManifest);
      const parsed = text === null ? null : parseJsonOrNull(text);
      if (typeof parsed === 'object' && parsed !== null) {
        const memberName: unknown = Reflect.get(parsed, 'name');
        if (typeof memberName === 'string' && memberName.length > 0) {
          provided.add(memberName);
        }
      }
    }
    workspacePackages.set(installRoot, provided);
    return provided;
  };
  const undeclared: UndeclaredSdkImport[] = [];
  for (const { manifest, name, files: users } of reaches.values()) {
    const installRoot = installRoots.get(manifest);
    const declared = await declarationsOf(manifest);
    const installed = installRoot
      ? await declarationsOf(path.join(installRoot, 'package.json'))
      : new Set<string>();
    const providedByWorkspace = installRoot
      ? await workspacePackagesOf(installRoot)
      : new Set<string>();
    if (declared.has(name) || installed.has(name) || providedByWorkspace.has(name)) {
      continue;
    }
    undeclared.push({
      boundary: path.relative(root, manifest).replaceAll('\\', '/'),
      package: name,
      files: [...new Set(users)].sort(),
      stood:
        (await installedDependency(name, path.dirname(manifest)))?.metadata.version ??
        null,
    });
  }
  return {
    undeclared: undeclared.sort(
      (left, right) =>
        left.boundary.localeCompare(right.boundary) ||
        left.package.localeCompare(right.package),
    ),
    unjudged: unjudged.sort(),
    judged: true,
  };
}

/** The blocking finding: what imports what, and the one declaration that settles it. */
export function assertNoUndeclaredSdkImports(scan: ApplicationImportScan): void {
  if (scan.undeclared.length === 0) return;
  const named = scan.undeclared.slice(0, REPORTED_FINDINGS).map((entry) => {
    const [first] = entry.files;
    const pin = entry.stood === null ? entry.package : `${entry.package}@${entry.stood}`;
    return `${entry.boundary} imports ${entry.package} in ${entry.files.length} file(s) (${first}) without declaring it (the import is code of the project, not one made on its behalf by stitchdevkit, which installs its own copy); declare ${pin}, or, if ${first} is a document, a measurement or other data and not application code, declare its root in .passport.json layout.documentationRoots`;
  });
  const more = scan.undeclared.length - named.length;
  throw new Error(
    `devkit-application-undeclared-import: ${named.join('; ')}${more > 0 ? `; and ${more} more` : ''}`,
  );
}
