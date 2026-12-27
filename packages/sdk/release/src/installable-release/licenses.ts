import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing, presenceOf } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { installedPackageRoot } from '../../../src/package-notices.ts';
import {
  type LicensedPackage,
  licenseMissing,
  licenseParts,
  readText,
} from './licensed-package.ts';
import { type RustLicenses, rustPackages } from './licenses-rust.ts';

const IdentitySchema = z.object({ name: z.string(), version: z.string() });
const LicenseSchema = z.object({ license: z.string().trim().min(1) });

/** What to do with a file the build wrote for the program, such as the installer it carries. */
const WRITTEN_BY_THE_BUILD =
  'If the build wrote this file itself, leave it out of `inputs` and add a file of every package that went into it';

export interface ReleaseLicensesOptions {
  /** The product and its own license: `Demo Tool (MIT)` and the text. */
  readonly product: { readonly title: string; readonly text: string };
  /** The repository of the product. A file in it that belongs to no installed package is the product's own. */
  readonly root: string;
  /**
   * The files the programs are made of, as the bundler lists them. Add one file of every package that gets
   * into the release in another way, such as its `package.json`. A file the build wrote itself has no license
   * of its own: leave it out, and add a file of every package that went into it. A tar archive in the repository
   * is opened, and a package in its `node_modules` that is not listed here is refused.
   */
  readonly inputs: readonly string[];
  /**
   * The folder relative `inputs` start from; `root` when it is left out. Bun writes the inputs of a
   * metafile from the folder the build ran in, which is not the root of the repository when a package
   * of a workspace builds itself.
   */
  readonly buildFolder?: string;
  /** The license of a package that ships no file with it or does not name it, by the name of the package. */
  readonly texts?: Readonly<Record<string, string>>;
  /** The programs written in Rust: their packages come from `cargo`, because no bundler lists them. */
  readonly rust?: RustLicenses;
  /** Whatever is no package: copied drawings, a font, a program beside the product's own. */
  readonly others?: readonly { readonly title: string; readonly text: string }[];
  /** The Bun inside a compiled program: its version and the text of its `LICENSE.md`. */
  readonly bun?: { readonly version: string; readonly text: string };
}

/** Whether another listed file is in the build folder: then the folder is right, and the build wrote and removed this one. */
async function isBuildFolder(from: string, inputs: readonly string[]): Promise<boolean> {
  const relative = inputs.filter((input) => !path.isAbsolute(input));
  const found = await Promise.all(
    relative.map((input) => presenceOf(() => realpath(path.resolve(from, input)))),
  );
  return found.some(({ status }) => status === 'ok');
}

/** Where a listed file really is: a package of the workspace is a link in node_modules, and its files are the product's own. */
async function located(
  input: string,
  from: string,
  inputs: readonly string[],
): Promise<string> {
  const file = path.resolve(from, input);
  try {
    return await realpath(file);
  } catch (error) {
    if (!isMissing(error)) throw error;
    throw licenseMissing(
      path.isAbsolute(input) || (await isBuildFolder(from, inputs))
        ? `there is no ${file}, and \`inputs\` names it. ${WRITTEN_BY_THE_BUILD}`
        : `there is no ${file}: \`inputs\` names ${input}, read from ${from}. Give the folder the build ran in as \`buildFolder\``,
    );
  }
}

const ARCHIVE = /\.(?:tgz|tar|tar\.gz)$/;
/** The manifest of an installed package at any depth, and not a `package.json` further inside one. */
const INSTALLED = ['**/node_modules/*/package.json', '**/node_modules/@*/*/package.json'];

/**
 * Refuses an archive of the build that holds a package nobody listed. The bundler names the archive as one file, so
 * the packages in it would go out without their licenses and nothing would say so.
 */
async function assertArchiveIsListed(file: string, listed: ReadonlySet<string>) {
  const held = await new Bun.Archive(await Bun.file(file).bytes()).files(INSTALLED);
  const missing = new Set<string>();
  for (const [name, manifest] of held) {
    const identity = IdentitySchema.safeParse(parseJsonOrNull(await manifest.text()));
    if (!identity.success)
      throw licenseMissing(
        `${name} in ${file} names no package: it needs \`name\` and \`version\``,
      );
    const said = `${identity.data.name} ${identity.data.version}`;
    if (!listed.has(said)) missing.add(said);
  }
  if (missing.size > 0)
    throw licenseMissing(
      `${file} holds ${[...missing].toSorted().join(', ')}, and \`inputs\` names no file of it. Add the \`package.json\` of every package in the archive, in the version that is there`,
    );
}

/** The installed packages that the files belong to, each version once. */
async function packagesOf(
  root: string,
  inputs: readonly string[],
  from: string,
): Promise<LicensedPackage[]> {
  const own = `${await realpath(root)}${path.sep}`;
  const folders = new Set<string>();
  const ownFiles: string[] = [];
  for (const input of inputs) {
    const file = await located(input, from, inputs);
    const folder = installedPackageRoot(file);
    if (folder !== null) folders.add(folder);
    else if (!file.startsWith(own))
      throw licenseMissing(
        `${file} is in no installed package and not in ${root}, so nothing says whose license it has. ${WRITTEN_BY_THE_BUILD}`,
      );
    else ownFiles.push(file);
  }
  const packages = new Map<string, LicensedPackage>();
  for (const folder of folders) {
    const manifest = path.join(folder, 'package.json');
    const said = parseJsonOrNull(await readText(manifest));
    const identity = IdentitySchema.safeParse(said);
    if (!identity.success)
      throw licenseMissing(
        `${manifest} names no package: it needs \`name\` and \`version\``,
      );
    const { name, version } = identity.data;
    const license = LicenseSchema.safeParse(said).data?.license ?? null;
    packages.set(`${name} ${version}`, { name, version, license, manifest });
  }
  const listed = new Set(packages.keys());
  // A package of the repository has the license of the product, so it is known by its name alone.
  for (const file of ownFiles.filter((own) => path.basename(own) === 'package.json')) {
    const own = IdentitySchema.safeParse(parseJsonOrNull(await readText(file)));
    if (own.success) listed.add(`${own.data.name} ${own.data.version}`);
  }
  for (const file of ownFiles.filter((own) => ARCHIVE.test(own)))
    await assertArchiveIsListed(file, listed);
  return [...packages.values()];
}

/**
 * The text of `licenses.txt` of a release: the licenses of everything the programs are really made of. A
 * package without a text is refused, and so is a text in `texts` that no package needs any more.
 */
export async function releaseLicenses(options: ReleaseLicensesOptions): Promise<string> {
  const { root, rust } = options;
  const parts = [
    ...(await licenseParts({
      packages: await packagesOf(root, options.inputs, options.buildFolder ?? root),
      given: options.texts ?? {},
      option: 'texts',
    })),
    ...(rust === undefined
      ? []
      : await licenseParts({
          packages: await rustPackages(rust, await realpath(root)),
          given: rust.texts ?? {},
          option: 'rust.texts',
        })),
  ];
  const { bun } = options;
  const titled = [
    ...(options.others ?? []),
    ...(bun === undefined
      ? []
      : [
          {
            title: `Bun ${bun.version}: https://github.com/oven-sh/bun/tree/bun-v${bun.version}`,
            text: bun.text,
          },
        ]),
  ];
  for (const { title, text } of [options.product, ...titled])
    if (!text.trim()) throw licenseMissing(`the license text of ${title} is empty`);
  const block = ({ title, text }: { title: string; text: string }) =>
    `${title}\n\n${text.trim()}`;
  return `${[block(options.product), ...parts.toSorted(), ...titled.map(block)].join(
    `\n\n${'-'.repeat(80)}\n\n`,
  )}\n`;
}
