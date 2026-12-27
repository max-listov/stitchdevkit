import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { installedPackageNotices } from '../../../src/package-notices.ts';
import { InstallableReleaseError } from './error.ts';

export const licenseMissing = (message: string) =>
  new InstallableReleaseError('installable-release-license-missing', message);

export const readText = async (file: string) => (await readFile(file, 'utf8')).trim();

/** A package whose code is in a program of the release. */
export interface LicensedPackage {
  readonly name: string;
  readonly version: string;
  /** What its manifest says; null when it says nothing. */
  readonly license: string | null;
  /** The `package.json` or `Cargo.toml` of it. */
  readonly manifest: string;
}

/** What to do about a package that says too little of its license, or null when it says enough. */
function lacks(
  { name, version, license, manifest }: LicensedPackage,
  shipped: string,
  texts: string,
): string | null {
  if (license === null)
    return `${name} ${version} does not name its license: ${manifest} has no \`license\`. Add it there, or say the whole license in \`${texts}\` by the name ${name}`;
  return shipped === ''
    ? `${name} ${version} ships no license text: add it to \`${texts}\` by the name ${name}`
    : null;
}

/**
 * The part of `licenses.txt` of every package. Packages that say too little are refused together, so that
 * nobody builds once for each of them; a given text that no package needs is refused too.
 */
export async function licenseParts(input: {
  readonly packages: readonly LicensedPackage[];
  readonly given: Readonly<Record<string, string>>;
  /** The option the given texts come from, as a refusal names it. */
  readonly option: string;
}): Promise<string[]> {
  const unused = new Set(Object.keys(input.given));
  const refusals: string[] = [];
  const parts: string[] = [];
  for (const one of input.packages) {
    const folder = path.dirname(one.manifest);
    const files = await installedPackageNotices(folder);
    const shipped = (
      await Promise.all(files.map((file) => readText(path.join(folder, file))))
    )
      .join('\n')
      .trim();
    const lack = lacks(one, shipped, input.option);
    const given = lack === null ? '' : (input.given[one.name]?.trim() ?? '');
    if (lack !== null && given === '') {
      refusals.push(lack);
      continue;
    }
    if (lack !== null) unused.delete(one.name);
    const title = `${one.name} ${one.version}${one.license === null ? '' : ` (${one.license})`}`;
    parts.push(
      `${title}\n\n${[given, shipped].filter((text) => text !== '').join('\n')}`,
    );
  }
  if (refusals.length > 0) throw licenseMissing(refusals.join('\n'));
  if (unused.size > 0)
    throw licenseMissing(
      `no package of the release needs the text given in \`${input.option}\` for ${[...unused].join(', ')}`,
    );
  return parts;
}
