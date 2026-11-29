import path from 'node:path';

/** Resolved installed StitchKit provider for a standalone program build. */
export interface ProgramStitchkit {
  from: string;
  manifest: string;
  packaging: string;
  resolve: (specifier: string) => string;
}

/** Resolve an installed StitchKit with its native packaging entrypoint from `from`. */
export function resolveProgramStitchkitFrom(from: string): ProgramStitchkit | null {
  try {
    const manifest = Bun.resolveSync('stitchkit/package.json', from);
    if (!manifest.split(path.sep).includes('node_modules')) return null;
    const packaging = Bun.resolveSync('stitchkit/files/packaging', from);
    return {
      from,
      manifest,
      packaging,
      resolve: (specifier: string) => {
        try {
          return Bun.resolveSync(specifier, from);
        } catch (cause) {
          throw new Error(
            `program-stitchkit-import-unavailable: ${specifier} from ${from}`,
            { cause },
          );
        }
      },
    };
  } catch {
    // tolerates: no installed provider or an older version without a packaging entrypoint;
    // the SDK owns that build and its native guard still refuses any foreign loader.
    return null;
  }
}
