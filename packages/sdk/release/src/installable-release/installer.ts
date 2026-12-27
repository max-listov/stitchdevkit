import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  type ProductDescription,
  ProductDescriptionSchema,
  productCommand,
} from 'stitchkit/products';
import { z } from 'zod';
import { shellQuote } from '../../../src/shell-quote.ts';
import { InstallableReleaseError } from './error.ts';
import { productVariable } from './release-secrets.ts';

const SYSTEMS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'] as const;
export type InstallerSystem = (typeof SYSTEMS)[number];
const BEGIN = '# --- product (begin)';
const END = '# --- product (end)';

/** Arguments the script passes on as words: nothing in them may mean something to a shell. */
const CommandWordsSchema = z
  .array(
    z.string().regex(/^[A-Za-z0-9._=/:-]+$/, 'a plain word without spaces or quotes'),
  )
  .min(1);

/** A path below a folder: no part of it is hidden, empty or a way up. */
const PLAIN_PATH =
  /^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*(?:\/[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*)*$/;

/** A path of the data below the home folder. It may be hidden and hold a space; no part of it is a way up. */
const DATA_PATH =
  /^(?!\.{1,2}(?:\/|$))[A-Za-z0-9_@+.-][A-Za-z0-9 ._@+-]*(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9_@+.-][A-Za-z0-9 ._@+-]*)*$/;

/** What a release holds for a system and how it is started there. */
const InstallerPartsSchema = z.strictObject({
  /** The name of the program in a release: `{system}` and, when the product wants it, `{version}`. */
  program: z
    .string()
    .regex(/^(?:[A-Za-z0-9_@+.-]|\{system\}|\{version\})+$/, 'a plain file name')
    .refine((name) => name.includes('{system}'), 'the name needs {system}')
    .optional(),
  /**
   * For a product of several files: the path of its command inside the archive that `program` names, such
   * as `bin/demo-tool`. The archive is a `.tar.gz` or a `.tgz`.
   */
  entry: z.string().regex(PLAIN_PATH, 'a plain path').optional(),
  /**
   * Removed: every product ships as one compiled program (`buildBunProgram`), directly or inside an archive.
   * Refused explicitly so an older declaration learns what to use instead.
   */
  bun: z
    .never({
      error:
        'compile the program into one file with buildBunProgram instead of shipping Bun beside it',
    })
    .optional(),
  /**
   * Arguments with which the installed command makes its service and its app follow its own version. It
   * runs after an installation, an update and a repeat, so it has to change nothing when all is well. A
   * code other than 0 brings the previous version back, which is then asked the same.
   */
  settle: CommandWordsSchema.optional(),
  /**
   * The same for the versions that people have and that know no `settle`: arguments that start their
   * service again when such a version returns. Leave it out once nobody updates from one of them.
   */
  settleEarlier: CommandWordsSchema.optional(),
  /**
   * For an earlier version that refuses to take over from a newer one: arguments with which the newer
   * command, just before it goes, hands over to that version what it holds, such as an agent beside its
   * service. A code other than 0 keeps the newer version. It is also asked when an update fails, and it has
   * to change nothing when there is nothing to hand over.
   */
  leaveForEarlier: CommandWordsSchema.optional(),
  /**
   * An installation from before this installer whose command tells no version when it is asked `--version`.
   * It is known by its folder: a link in `~/.local/share/<id>` leads to the version in use, and the command
   * leads through that link, or is a script that does nothing but `exec` a program there. Leave it out once
   * nobody updates from one of them.
   */
  earlier: z
    .strictObject({
      /** The link, from `~/.local/share/<id>`: `service/current`. */
      link: z
        .string()
        .regex(PLAIN_PATH, 'a plain path')
        .refine(
          (link) => !/^program(?:\/|$)/.test(link),
          'the folder program belongs to this installer',
        ),
      /** Where the link leads, from its own folder: `releases/{version}`, or `releases/{version}-*` with a build after the version. */
      leadsTo: z
        .string()
        .regex(
          /^(?:[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*\/)*\{version\}(?:-\*)?$/,
          'a plain path that ends in {version} or {version}-*',
        ),
    })
    .optional(),
  /**
   * What a new version may change so that the one before cannot read it any more, a database for one. It is
   * copied before an update, and when that fails it returns together with the previous version. The copy goes
   * once the new version runs. Without this a failed update brings back the program alone.
   */
  data: z
    .strictObject({
      /**
       * Files or folders from the home folder: `.local/share/demo-tool/demo.db`. The `-wal` and `-journal`
       * that SQLite keeps beside a file go with it, and its `-shm` is made anew. A folder holds no socket.
       */
      paths: z.array(z.string().regex(DATA_PATH, 'a path from the home folder')).min(1),
      /**
       * Arguments with which the command stops everything of the product that writes there, the service and
       * the app, and remembers which of them ran. Asked again before `resume`, it adds what runs now to
       * that. A code other than 0 before an update keeps the version that is there.
       */
      pause: CommandWordsSchema,
      /**
       * Arguments with which it starts what `pause` remembers, waits until it answers and then forgets it.
       * It goes by what is installed at that time, which may be the version before its own: the newer of
       * the two commands is asked for both, because the older one may be from before these words. A code
       * other than 0 after an update brings the previous version back.
       */
      resume: CommandWordsSchema,
    })
    .optional(),
  /** Arguments of the questions for a person. They run only at a terminal. */
  setup: CommandWordsSchema.optional(),
});
type InstallerParts = z.output<typeof InstallerPartsSchema>;

const PLATFORMS = ['darwin', 'linux'] as const;
type Platform = (typeof PLATFORMS)[number];

const platformOf = (system: InstallerSystem): Platform =>
  system.startsWith('darwin-') ? 'darwin' : 'linux';

/** Why the parts of one platform are no release, or `null`. */
function brokenParts({
  program,
  entry,
  settle,
  settleEarlier,
  leaveForEarlier,
  earlier,
  data,
}: InstallerParts) {
  if (program === undefined)
    return { field: 'program', message: 'names no program for this system' };
  const archive = /\.(?:tar\.gz|tgz)$/.test(program);
  if (archive !== (entry !== undefined))
    return {
      field: 'entry',
      message: 'an archive needs the path of its command, and a single program has none',
    };
  if (earlier !== undefined && settle !== undefined && settleEarlier === undefined)
    return {
      field: 'settleEarlier',
      message: 'a version that does not tell which one it is knows no `settle` either',
    };
  if (data !== undefined && settle === undefined)
    return {
      field: 'data',
      message: 'the previous version takes its service over again with `settle`',
    };
  if (leaveForEarlier !== undefined && (!settle || !settleEarlier))
    return {
      field: 'leaveForEarlier',
      message:
        'it goes before `settleEarlier` of the version that returns, and `settle` takes back what was handed over',
    };
  return null;
}

/** What `install.sh` of a product says and does that another product's does not. Data alone. */
export const ProductInstallerDeclarationSchema = InstallerPartsSchema.extend({
  product: ProductDescriptionSchema.refine(
    (product) =>
      PLATFORMS.every((platform) =>
        /^[A-Za-z0-9._@+-]+$/.test(productCommand(product, platform)),
      ),
    'the installer puts the command into ~/.local/bin, so the product names it without a path',
  ).refine(({ label }) => !/[\n\r]/.test(label), 'the label is one line'),
  /** The systems a release has a program for. Another one is refused before anything is read. */
  systems: z
    .array(z.enum(SYSTEMS))
    .min(1)
    .refine(
      (systems) => new Set(systems).size === systems.length,
      'a system is named twice',
    ),
  /** What is different on a Mac. A field that is said here is used there in place of the common one. */
  darwin: InstallerPartsSchema.optional(),
  /** What is different on Linux. */
  linux: InstallerPartsSchema.optional(),
}).superRefine((declaration, context) => {
  for (const platform of PLATFORMS) {
    if (!declaration.systems.some((system) => platformOf(system) === platform)) {
      if (declaration[platform])
        context.addIssue({
          code: 'custom',
          path: [platform],
          message: 'systems names none of these systems',
        });
      continue;
    }
    const parts = { ...declaration, ...declaration[platform] };
    const own = `.local/share/${declaration.product.id}/program/`;
    const inside = parts.data?.paths.find(
      (place) => own.startsWith(`${place}/`) || `${place}/`.startsWith(own),
    );
    if (inside !== undefined)
      context.addIssue({
        code: 'custom',
        path: [platform, 'data'],
        message: `${inside} holds ${own} or lies in it, and that folder belongs to this installer: name the files themselves`,
      });
    const broken = brokenParts(parts);
    if (broken)
      context.addIssue({
        code: 'custom',
        path: [platform, broken.field],
        message: broken.message,
      });
  }
});
export type ProductInstallerDeclaration = z.input<
  typeof ProductInstallerDeclarationSchema
>;

/** The declaration with `partsOf`: what the release holds for one system, the common fields and its own. */
export function readInstallerDeclaration(input: ProductInstallerDeclaration) {
  const parsed = ProductInstallerDeclarationSchema.safeParse(input);
  if (parsed.success) {
    const { product, systems, darwin, linux, ...common } = parsed.data;
    const own = { darwin, linux };
    return {
      product,
      systems,
      partsOf: (system: InstallerSystem) => {
        const parts = { ...common, ...own[platformOf(system)] };
        /* The schema has refused a system without a program. */
        return { ...parts, program: parts.program ?? '' };
      },
    };
  }
  throw new InstallableReleaseError(
    'installable-release-declaration-invalid',
    z.prettifyError(parsed.error),
  );
}

function keyBody(keyId: string, pem: string): string {
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType === 'ed25519')
      return key.export({ type: 'spki', format: 'der' }).toString('base64');
  } catch {
    // tolerates: a text that is no key and a key of another kind get the same answer below.
  }
  throw new InstallableReleaseError(
    'installable-release-key-invalid',
    `${keyId} is not an Ed25519 public key in PEM`,
  );
}

/** The name of the program for one system in a release of this version. */
export function installerProgramName(
  { program }: { readonly program: string },
  system: InstallerSystem,
  version: string,
) {
  return program.replaceAll('{system}', system).replaceAll('{version}', version);
}

/** Where a person takes the script. The latest release of a shared repository may be another product. */
function scriptAddress({ repository, tagPrefix }: ProductDescription): string {
  const release =
    tagPrefix === undefined ? 'latest/download' : `download/${tagPrefix}<version>`;
  return `https://github.com/${repository}/releases/${release}/install.sh`;
}

/** What `for_system` of the script sets. */
function partLines(
  command: string,
  parts: InstallerParts & { readonly program: string },
): string[] {
  const words = (value: readonly string[] = []) => shellQuote(value.join(' '));
  return [
    `command_name=${shellQuote(command)}`,
    `program_file=${shellQuote(parts.program)}`,
    `entry=${shellQuote(parts.entry ?? '')}`,
    `settle=${words(parts.settle)}`,
    `settle_earlier=${words(parts.settleEarlier)}`,
    `leave_for_earlier=${words(parts.leaveForEarlier)}`,
    `earlier_link=${shellQuote(parts.earlier?.link ?? '')}`,
    `earlier_leads_to=${shellQuote(parts.earlier?.leadsTo ?? '')}`,
    `data=${shellQuote((parts.data?.paths ?? []).join('\n'))}`,
    `pause=${words(parts.data?.pause)}`,
    `resume=${words(parts.data?.resume)}`,
    `setup=${words(parts.setup)}`,
  ];
}

/**
 * `install.sh` of a product: one script for every product, with a block at its head that says which one
 * it is. A product keeps the declaration and not a copy of the script.
 */
export function renderProductInstaller(input: ProductInstallerDeclaration): string {
  const { product, systems, partsOf } = readInstallerDeclaration(input);
  const script = readFileSync(
    fileURLToPath(new URL('./installer.sh', import.meta.url)),
    'utf8',
  );
  const from = script.indexOf(BEGIN);
  const to = script.indexOf(END);
  if (from < 0 || to < from)
    throw new Error('installer.sh does not mark the block of the product');
  const block = [
    BEGIN,
    `# Installs or updates ${product.label} for the current user:`,
    `#   curl -fsSL ${scriptAddress(product)} | sh`,
    '# DevKit writes this block from what the product says about itself; everything below is one text for every product.',
    `tool=${shellQuote(product.id)}`,
    `label=${shellQuote(product.label)}`,
    `repository=${shellQuote(product.repository)}`,
    `tag_prefix=${shellQuote(product.tagPrefix ?? '')}`,
    `release_keys=${shellQuote(
      Object.entries(product.publicKeys)
        .map(([keyId, pem]) => keyBody(keyId, pem))
        .join(' '),
    )}`,
    `systems=${shellQuote(systems.join(' '))}`,
    'for_system() { # name of a system',
    '  case "$1" in',
    ...PLATFORMS.flatMap((platform) => {
      const system = systems.find((name) => platformOf(name) === platform);
      if (system === undefined) return [];
      const lines = partLines(productCommand(product, platform), partsOf(system)).map(
        (line) => `      ${line}`,
      );
      return [`    ${platform}-*)`, ...lines, '      ;;'];
    }),
    '  esac',
    '}',
    `release_address=\${${productVariable(product.id, 'RELEASE')}:-}`,
    '',
  ].join('\n');
  return `${script.slice(0, from)}${block}${script.slice(to)}`;
}
