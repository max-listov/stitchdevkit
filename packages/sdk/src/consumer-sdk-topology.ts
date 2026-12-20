import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from './bounded-file.ts';
import {
  assertNoDependencyOverrides,
  isPreviewPin,
  type PreviewPin,
  specAgreesWithPin,
} from './consumer-dependency-overrides.ts';
import { workspaceManifestFiles } from './consumer-install-roots.ts';
import { INSTALL_DEPENDENCY_SECTIONS } from './consumer-update/schemas.ts';
import { isMissing } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { packagePreviewPins } from './package-preview.ts';
import { SemanticVersionSchema } from './semantic-version.ts';

const MANIFEST_MAX_BYTES = 1_048_576;

const SectionsSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
});

/** A manifest of the installation boundary that declares the SDK or one of the libraries it takes as a peer. */
interface DeclaringManifest {
  file: string;
  sections: z.infer<typeof SectionsSchema>;
}

async function manifestText(
  file: string,
  packageContents: Readonly<Record<string, string>>,
): Promise<string | null> {
  const planned = packageContents[file];
  if (planned !== undefined) return planned;
  try {
    return await readBoundedRegularFile(file, MANIFEST_MAX_BYTES);
  } catch (cause) {
    if (isMissing(cause)) return null;
    throw cause;
  }
}

/**
 * Every manifest of one installation boundary that declares the SDK or a library it takes as a
 * peer: the boundary's own, each workspace member's and the declaring files the receipt names.
 * The package manager gives each of them the copy its own declaration asks for, so a copy the
 * root agrees to is no evidence about a member.
 */
export async function declaringManifests(input: {
  boundary: string;
  declaringFiles: readonly string[];
  packageContents: Readonly<Record<string, string>>;
  peerNames: Iterable<string>;
}): Promise<DeclaringManifest[]> {
  const names = new Set([DEVKIT_PACKAGE_NAME, ...input.peerNames]);
  const files = new Set([
    path.join(input.boundary, 'package.json'),
    ...(await workspaceManifestFiles(input.boundary)),
    ...input.declaringFiles,
  ]);
  const found: DeclaringManifest[] = [];
  for (const file of [...files].sort()) {
    const text = await manifestText(file, input.packageContents);
    if (text === null) continue;
    let sections: DeclaringManifest['sections'];
    try {
      sections = SectionsSchema.parse(JSON.parse(text));
    } catch (cause) {
      throw new Error(
        `devkit-sdk-manifest-unreadable: ${file}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
    if (
      Object.values(sections).some((entries) =>
        Object.keys(entries ?? {}).some((name) => names.has(name)),
      )
    )
      found.push({ file, sections });
  }
  return found;
}

/**
 * Each receipt-owned declaration points to the one verified DevKit artifact, and no installation
 * root forces a version of what that artifact depends on: the package manager would install the
 * SDK against dependencies it was not qualified on. A library the SDK takes as a peer is held to
 * its range in every manifest of the boundary that declares it.
 */
export async function assertConsumerSdkTopology(input: {
  /** The consumer root, whose package previews (`.devkit/previews/`) may pin what the SDK depends on. */
  consumerRoot: string;
  items: readonly { name: string; packageFile: string; nextSpec: string }[];
  packageRoots: ReadonlyMap<string, string>;
  packageContents: Readonly<Record<string, string>>;
  /** Everything the verified SDK asks of the installation, by name: exact versions and peer ranges. */
  sdkDependencies: Readonly<Record<string, string>>;
  /** The required peers of the verified SDK, by name, with their ranges: the application's own copies. */
  sdkPeers: Readonly<Record<string, string>>;
  /** Optional pre-read map of the consumer's intact/invalid package previews. */
  previews?: ReadonlyMap<string, PreviewPin>;
}): Promise<void> {
  const previews = input.previews ?? (await packagePreviewPins(input.consumerRoot));
  const roots = new Map<string, string[]>();
  for (const item of input.items) {
    const boundary = input.packageRoots.get(item.packageFile);
    if (!boundary)
      throw new Error(`Unresolved SDK installation boundary: ${item.packageFile}`);
    roots.set(boundary, [...(roots.get(boundary) ?? []), item.packageFile]);
    if (item.name !== DEVKIT_PACKAGE_NAME)
      throw new Error(`devkit-sdk-package-set-invalid: ${item.name}`);
    const manifest = item.packageFile;
    const text =
      input.packageContents[manifest] ??
      (await readBoundedRegularFile(manifest, MANIFEST_MAX_BYTES));
    const sections = SectionsSchema.parse(JSON.parse(text));
    const specs = INSTALL_DEPENDENCY_SECTIONS.flatMap((section) => {
      const value = sections[section]?.[DEVKIT_PACKAGE_NAME];
      return value === undefined ? [] : [value];
    });
    const spec = specs[0];
    const matchesFileSpec =
      spec?.startsWith('file:') &&
      item.nextSpec.startsWith('file:') &&
      path.resolve(path.dirname(manifest), spec.slice(5)) ===
        path.resolve(path.dirname(manifest), item.nextSpec.slice(5));
    const matchesExactNpmSpec =
      spec !== undefined &&
      SemanticVersionSchema.safeParse(item.nextSpec).success &&
      spec === item.nextSpec;
    if (specs.length !== 1 || (!matchesFileSpec && !matchesExactNpmSpec))
      throw new Error(`devkit-sdk-declaration-mismatch: ${manifest}`);
  }
  for (const [root, declaringFiles] of roots) {
    const manifestFile = path.join(root, 'package.json');
    const manifest: unknown = JSON.parse(
      input.packageContents[manifestFile] ??
        (await readBoundedRegularFile(manifestFile, MANIFEST_MAX_BYTES)),
    );
    assertNoDependencyOverrides({
      manifestFile,
      manifest,
      pins: input.sdkDependencies,
      previews,
    });
    assertPeerRangesHeld(
      await declaringManifests({
        boundary: root,
        declaringFiles,
        packageContents: input.packageContents,
        peerNames: Object.keys(input.sdkPeers),
      }),
      input.sdkPeers,
      previews,
    );
  }
}

/**
 * Whether a spec names a version a range can be compared with. A dist-tag, a workspace or catalog
 * reference and a path name none, so the copy they install is whatever the package manager
 * finds, which is the question the check exists to ask.
 */
function namesAVersion(spec: string): boolean {
  const bare = spec.trim().replace(/(?<=\d)-[0-9A-Za-z.-]+/g, '');
  return /\d/.test(bare) && /^[\s\d.xX*^~<>=|v-]+$/.test(bare);
}

/**
 * A library the SDK takes as a peer is the project's own copy, so a manifest that declares it
 * below the range the SDK asks for would run the SDK on a copy it was not qualified on, and a
 * spec that names no version cannot be judged at all. Refused before anything is written; a
 * manifest that does not declare the library is given a copy by the package manager, and the
 * doctor judges that the copies it resolves are one.
 */
export function peerRangeFindings(
  manifests: readonly DeclaringManifest[],
  peers: Readonly<Record<string, string>>,
  previews?: ReadonlyMap<string, PreviewPin>,
): { conflicts: string[]; unreadable: string[] } {
  const conflicts: string[] = [];
  const unreadable: string[] = [];
  for (const { file, sections } of manifests)
    for (const [name, range] of Object.entries(peers))
      for (const [section, entries] of Object.entries(sections)) {
        const spec = entries?.[name];
        if (spec === undefined) continue;
        if (
          previews !== undefined &&
          isPreviewPin({ manifestFile: file, name, spec, pin: range, previews })
        )
          continue;
        const at = `${file} ${section}["${name}"] is ${spec}`;
        if (!namesAVersion(spec)) unreadable.push(`${at}, which names no version`);
        else if (!specAgreesWithPin(spec, range))
          conflicts.push(`${at}, the SDK needs ${name} ${range}`);
      }
  return { conflicts, unreadable };
}

function assertPeerRangesHeld(
  manifests: readonly DeclaringManifest[],
  peers: Readonly<Record<string, string>>,
  previews?: ReadonlyMap<string, PreviewPin>,
): void {
  const { conflicts, unreadable } = peerRangeFindings(manifests, peers, previews);
  const advice = 'declare a version in that range in that manifest';
  if (conflicts.length > 0)
    throw new Error(
      `devkit-sdk-peer-conflict: ${[...conflicts, ...unreadable].join('; ')}; ${advice}, or run the update with --align to have it written`,
    );
  if (unreadable.length > 0)
    throw new Error(
      `devkit-sdk-peer-spec-unreadable: ${unreadable.join('; ')}; ${advice}`,
    );
}
