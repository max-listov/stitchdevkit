import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { workspaceManifestFiles } from '../consumer-install-roots.ts';
import { packagePreviewPins } from '../package-preview.ts';
import {
  applyAlignment,
  type ConsumerAlignment,
  findAlignment,
  publicFinding,
} from './alignment.ts';
import type { UndeclaredSdkImport } from './application-imports.ts';
import { JsonObjectSchema } from './plan-json.ts';

export function withAlignmentReport(
  error: unknown,
  alignment: ConsumerAlignment,
): unknown {
  if (!(error instanceof Error) || alignment.findings.length === 0 || alignment.applied)
    return error;
  const lines = alignment.findings.map(
    (finding) =>
      `  ${finding.file} ${finding.at}: ${finding.current} → ${finding.required} (${finding.kind})`,
  );
  return new Error(
    `${error.message}\nEverything the suite's pins ask of this project:\n${lines.join('\n')}\nrun the update with --align to have them written`,
    { cause: error },
  );
}

/**
 * Where the project's manifests disagree with the exact versions the suite installs for itself,
 * reported before anything is written and, with `apply`, rewritten in the same transaction.
 */
export async function alignManifests(input: {
  consumerRoot: string;
  manifestFiles: readonly string[];
  boundaries: readonly string[];
  packageContents: Map<string, string>;
  packageRaw: Map<string, Record<string, unknown>>;
  pins: Readonly<Record<string, string>>;
  apply: boolean;
  /** Imports of the suite's dependencies that no manifest of the boundary declares. */
  undeclared: readonly UndeclaredSdkImport[];
}): Promise<ConsumerAlignment> {
  const relative = (file: string) =>
    path.relative(input.consumerRoot, file).replaceAll('\\', '/');
  const texts = new Map<string, string>();
  for (const file of new Set([...input.manifestFiles, ...input.packageContents.keys()])) {
    if (path.basename(file) !== 'package.json') continue;
    const text =
      input.packageContents.get(file) ??
      (await readBoundedRegularFileOrNull(file, 1_048_576));
    if (text !== null) texts.set(relative(file), text);
  }
  /* Catalogs are written in the workspace root's manifest, wherever the declaring member is. */
  const rootFile = path.join(input.consumerRoot, 'package.json');
  const rootText =
    input.packageContents.get(rootFile) ??
    (await readBoundedRegularFileOrNull(rootFile, 1_048_576));
  const root =
    rootText === null ? undefined : { file: relative(rootFile), text: rootText };
  const found = findAlignment({
    manifests: Object.fromEntries(texts),
    boundaries: new Set(input.boundaries),
    pins: input.pins,
    ...(root ? { root } : {}),
    consumerRoot: input.consumerRoot,
    previews: await packagePreviewPins(input.consumerRoot),
  });
  /* A catalog entry is a finding in a file no declaration came from; applying it needs that file's text. */
  if (
    root &&
    found.some((finding) => finding.file === root.file) &&
    !texts.has(root.file)
  )
    texts.set(root.file, root.text);
  /* An import nobody declared is settled by declaring the package at the suite's exact version. */
  for (const reach of input.undeclared) {
    const required = input.pins[reach.package];
    if (required === undefined) continue;
    if (!texts.has(reach.boundary)) {
      const text = await readBoundedRegularFileOrNull(
        path.join(input.consumerRoot, reach.boundary),
        1_048_576,
      );
      if (text === null) continue;
      texts.set(reach.boundary, text);
    }
    found.push({
      file: reach.boundary,
      kind: 'undeclared-import',
      name: reach.package,
      at: `dependencies.${reach.package}`,
      current: `not declared (imported in ${reach.files[0] ?? 'application code'})`,
      required,
      path: ['dependencies', reach.package],
    });
  }
  if (input.apply)
    for (const [file, text] of texts) {
      const mine = found.filter((finding) => finding.file === file);
      if (mine.length === 0) continue;
      const next = applyAlignment(text, mine);
      const absolute = path.join(input.consumerRoot, file);
      input.packageContents.set(absolute, next);
      input.packageRaw.set(absolute, JsonObjectSchema.parse(JSON.parse(next)));
    }
  return {
    schemaVersion: 1,
    applied: input.apply,
    findings: found.map(publicFinding),
  };
}

/**
 * The two shapes a workspace declaration takes, and the fields a package may
 * declare a dependency in. Read as schemas rather than asserted, because a
 * consumer's package.json is somebody else's file and the only honest reading
 * of an unknown shape is one that can fail.
 */
const MemberDependenciesSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
});

export function declarationKey(packageFile: string, name: string): string {
  return `${packageFile}\0${name}`;
}

/**
 * Every suite package a consumer package file declares without the receipt
 * listing that file for that package, as `<file> (<package>)`.
 *
 * `bun install` resolves the whole workspace no matter which directory it runs
 * in, so a declaration the receipt never lists is still installed — and its
 * `file:` specifier still points at the archive this update is about to
 * replace. The update rewrites what the receipt declares, deletes the previous
 * archive, and the install then fails on the one declaration nobody rewrote:
 *
 *     error: ENOENT extracting tarball from <package>
 *     error: <package>@file:../../<old archive> failed to resolve
 *
 * Reproduced in a two-member workspace before this refusal existed. The
 * failure arrives mid-transaction, names a file the consumer never edited, and
 * says nothing about the declaration that is actually missing — so it is
 * refused here instead, before anything is written, naming the file to add.
 *
 * The unit is the pair, not the file. A root package listed for one suite
 * package and declaring a second one it was never listed for passed a
 * file-level check; its second declaration stayed on the replaced archive, and
 * a consumer that had just added the release runtime to its root found it
 * pointing at a deleted file after the next update.
 */
export async function undeclaredSuiteDeclarations(input: {
  consumerRoot: string;
  declared: ReadonlySet<string>;
  declaredFiles: ReadonlySet<string>;
  dependencyNames: ReadonlySet<string>;
}): Promise<string[]> {
  const rootPackageFile = path.join(input.consumerRoot, 'package.json');
  const rootPackage = await readBoundedRegularFileOrNull(rootPackageFile);
  if (rootPackage === null) return [];
  const candidates = new Set<string>([
    rootPackageFile,
    ...input.declaredFiles,
    ...(await workspaceManifestFiles(input.consumerRoot)),
  ]);
  const undeclared: string[] = [];
  for (const file of candidates) {
    const text = await readBoundedRegularFileOrNull(file);
    if (text === null) continue;
    const member = MemberDependenciesSchema.safeParse(JSON.parse(text));
    if (!member.success) continue;
    const names = new Set(
      [
        member.data.dependencies,
        member.data.devDependencies,
        member.data.optionalDependencies,
        member.data.peerDependencies,
      ].flatMap((field) => Object.keys(field ?? {})),
    );
    const relative = path.relative(input.consumerRoot, file).replaceAll('\\', '/');
    for (const name of [...names].sort()) {
      if (!input.dependencyNames.has(name)) continue;
      if (input.declared.has(declarationKey(file, name))) continue;
      undeclared.push(`${relative} (${name})`);
    }
  }
  return undeclared.sort();
}
