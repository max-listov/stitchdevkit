import path from 'node:path';
import { z } from 'zod';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { CommandStartError } from '../../../src/command-error.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { type LicensedPackage, licenseMissing } from './licensed-package.ts';

/** A program of the release written in Rust, as `cargo build` was asked for it. */
export interface RustProgram {
  /** The folder of its `Cargo.toml`, from `root`. */
  readonly folder: string;
  /** What it is built for: `aarch64-apple-darwin`. Only the packages of these systems are listed. */
  readonly targets: readonly string[];
  readonly features?: readonly string[];
  readonly defaultFeatures?: boolean;
}

export interface RustLicenses {
  readonly programs: readonly RustProgram[];
  /** The license of a package that ships no text or does not name it, by the name of the package. */
  readonly texts?: Readonly<Record<string, string>>;
  /** The program itself; `cargo` of `PATH` when it is left out. */
  readonly cargo?: string;
}

const CARGO_TIMEOUT_MS = 10 * 60_000;
const METADATA_BYTES = 256 * 1024 * 1024;

const MetadataSchema = z.object({
  packages: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      version: z.string(),
      license: z.string().nullable(),
      license_file: z.string().nullable(),
      /** Null for a package that is taken from a folder and not from a registry or a repository. */
      source: z.string().nullable(),
      manifest_path: z.string(),
    }),
  ),
  resolve: z.object({
    /** Null when the folder is a workspace and no package of its own. */
    root: z.string().nullable(),
    nodes: z.array(
      z.object({
        id: z.string(),
        deps: z.array(
          z.object({
            pkg: z.string(),
            dep_kinds: z.array(z.object({ kind: z.string().nullable() })),
          }),
        ),
      }),
    ),
  }),
});
type Metadata = z.infer<typeof MetadataSchema>;

async function readMetadata(input: {
  cargo: string;
  folder: string;
  target: string;
  program: RustProgram;
}): Promise<Metadata> {
  const { cargo, folder, target, program } = input;
  const what = `the packages of ${folder} for ${target}`;
  const outcome = await runFiniteCommand({
    argv: [
      cargo,
      'metadata',
      '--locked',
      '--format-version',
      '1',
      '--filter-platform',
      target,
      ...(program.defaultFeatures === false ? ['--no-default-features'] : []),
      ...(program.features?.length ? ['--features', program.features.join(',')] : []),
    ],
    /* The folder decides the toolchain and the registries, as it does for the build. */
    cwd: folder,
    environment: 'ambient',
    timeoutMs: CARGO_TIMEOUT_MS,
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: METADATA_BYTES } },
  }).catch((error: unknown) => {
    if (!(error instanceof CommandStartError)) throw error;
    throw licenseMissing(
      error.missingDirectory === null
        ? `nothing lists ${what}: there is no ${cargo} on this computer. Run it where the program is built, or name it in \`rust.cargo\``
        : `there is no ${folder}, and \`rust.programs\` names it`,
    );
  });
  if (outcome.exitCode !== 0)
    throw licenseMissing(
      `cargo did not list ${what}: ${commandText(outcome, 'stderr', { trim: true, invalid: 'replace' })}`,
    );
  const metadata = MetadataSchema.safeParse(
    parseJsonOrNull(commandText(outcome, 'stdout', { trim: false })),
  );
  if (!metadata.success)
    throw licenseMissing(
      `cargo listed ${what} in a form this version does not read: ${z.prettifyError(metadata.error)}`,
    );
  return metadata.data;
}

/** The ids of what the program is linked from: dependencies of the build and of the tests are not in it. */
function linked({ resolve }: Metadata, root: string): Set<string> {
  const nodes = new Map(resolve.nodes.map((node) => [node.id, node.deps]));
  const found = new Set([root]);
  /* A set gives out what is added while it is walked. */
  for (const id of found)
    for (const { pkg, dep_kinds } of nodes.get(id) ?? [])
      if (dep_kinds.some(({ kind }) => kind === null)) found.add(pkg);
  return found;
}

/** The packages of all Rust programs of the release, each version once, without the product's own. */
export async function rustPackages(
  rust: RustLicenses,
  root: string,
): Promise<LicensedPackage[]> {
  const packages = new Map<string, LicensedPackage>();
  for (const program of rust.programs) {
    const folder = path.resolve(root, program.folder);
    if (program.targets.length === 0)
      throw licenseMissing(
        `\`rust.programs\` does not say what ${folder} is built for: name its \`targets\``,
      );
    for (const target of program.targets) {
      const metadata = await readMetadata({
        cargo: rust.cargo ?? 'cargo',
        folder,
        target,
        program,
      });
      const start = metadata.resolve.root;
      if (start === null)
        throw licenseMissing(
          `${folder} is a workspace of several packages: name the folder of the program in \`rust.programs\``,
        );
      const ids = linked(metadata, start);
      for (const one of metadata.packages) {
        const inside = !path.relative(root, one.manifest_path).startsWith('..');
        if (!ids.has(one.id) || (one.source === null && inside)) continue;
        packages.set(`${one.name} ${one.version} ${one.source}`, {
          name: one.name,
          version: one.version,
          license: one.license ?? one.license_file,
          manifest: one.manifest_path,
        });
      }
    }
  }
  return [...packages.values()];
}
