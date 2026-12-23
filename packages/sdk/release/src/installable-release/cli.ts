import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type ProductDescription, ProductDescriptionSchema } from 'stitchkit/products';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import {
  NodeCliUsageError,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import { InstallableReleaseError } from './error.ts';
import { proveProductInstaller } from './proof.ts';
import { InstallableReleaseDeclarationSchema, sealInstallableRelease } from './seal.ts';
import { verifyInstallableRelease } from './verify.ts';

const USAGE = `${[
  'Usage: devkit installable seal --product <module> --folder <dir> --release <release.json> [--key <private.pem>] [--second-key <private.pem>] [--sign-with <key id>[,<key id>]] [--json]',
  '       devkit installable verify --product <module> --folder <dir> [--unsigned] [--json]',
  '       devkit installable prove --product <module> --folder <dir> --older <dir> [--json]',
  '<module> exports `product`, the description of the release contract (ProductDescription of stitchkit/products).',
  'seal writes manifest.json, SHA256SUMS and SHA256SUMS.sig; without a key the release stays unsigned.',
  '--sign-with names the keys of the product that sign; one it leaves out is a spare. Every key signs when it is absent.',
  'prove runs install.sh of both releases in clean home folders and needs no key of the product.',
  'Exit: 0 done or proved, 1 refused or not proved, 2 invalid arguments.',
].join('\n')}\n`;

const MAX_DOCUMENT_BYTES = 1024 * 1024;

interface InstallableReleaseCli {
  readonly cwd: string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

type Options = Readonly<Record<string, string | number | boolean>>;

function filePath(cwd: string, options: Options, name: string): string {
  const value = options[name];
  if (typeof value !== 'string' || value === '')
    throw new NodeCliUsageError(`${name} is required`, null);
  return path.resolve(cwd, value);
}

/** The product describes itself in one place, the entry its package exports. */
async function readProduct(file: string): Promise<ProductDescription> {
  // load-on-demand: the entry of the product is named on the command line.
  const module: unknown = await loadOnDemand(() => import(pathToFileURL(file).href));
  const described = z.object({ product: ProductDescriptionSchema }).safeParse(module);
  if (!described.success)
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      `${file} exports no product description: ${z.prettifyError(described.error)}`,
    );
  return described.data.product;
}

async function readDeclaration(file: string) {
  const declared = InstallableReleaseDeclarationSchema.safeParse(
    parseJsonOrNull(await readBoundedRegularFile(file, MAX_DOCUMENT_BYTES)),
  );
  if (!declared.success)
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      `${file}: ${z.prettifyError(declared.error)}`,
    );
  return declared.data;
}

async function seal(args: string[], cli: InstallableReleaseCli): Promise<number> {
  const options = parseFixedNodeReleaseArguments(args, {
    '--product': 'string',
    '--folder': 'string',
    '--release': 'string',
    '--key': 'string',
    '--second-key': 'string',
    '--sign-with': 'string',
    '--json': 'flag',
  });
  const folder = filePath(cli.cwd, options, '--folder');
  const product = await readProduct(filePath(cli.cwd, options, '--product'));
  const release = await readDeclaration(filePath(cli.cwd, options, '--release'));
  const keyFiles = ['--key', '--second-key'].filter(
    (name) => options[name] !== undefined,
  );
  const privateKeys = await Promise.all(
    keyFiles.map((name) => readFile(filePath(cli.cwd, options, name), 'utf8')),
  );
  const signWith = options['--sign-with'];
  if (signWith !== undefined && privateKeys.length === 0)
    throw new NodeCliUsageError('--sign-with needs --key', null);
  const sealed = await sealInstallableRelease({
    folder,
    product,
    release,
    privateKeys,
    ...(typeof signWith === 'string' ? { signWith: signWith.split(',') } : {}),
  });
  const { version, assets } = sealed.manifest;
  cli.stdout(
    options['--json']
      ? `${JSON.stringify({ tool: product.id, version, folder, signedWith: sealed.signedWith })}\n`
      : `sealed ${product.id} ${version}: ${assets.length} files, ${sealed.signedWith.length === 0 ? 'unsigned' : `signed with ${sealed.signedWith.join(' and ')}`}\n`,
  );
  return 0;
}

async function verify(args: string[], cli: InstallableReleaseCli): Promise<number> {
  const options = parseFixedNodeReleaseArguments(args, {
    '--product': 'string',
    '--folder': 'string',
    '--unsigned': 'flag',
    '--json': 'flag',
  });
  const folder = filePath(cli.cwd, options, '--folder');
  const product = await readProduct(filePath(cli.cwd, options, '--product'));
  const { manifest, signedWith } = await verifyInstallableRelease({
    folder,
    product,
    unsigned: options['--unsigned'] === true,
  });
  cli.stdout(
    options['--json']
      ? `${JSON.stringify({ tool: product.id, version: manifest.version, folder, signedWith })}\n`
      : `verified ${product.id} ${manifest.version}: ${signedWith.length === 0 ? 'unsigned' : `signed with ${signedWith.join(' and ')}`}\n`,
  );
  return 0;
}

async function prove(args: string[], cli: InstallableReleaseCli): Promise<number> {
  const options = parseFixedNodeReleaseArguments(args, {
    '--product': 'string',
    '--folder': 'string',
    '--older': 'string',
    '--json': 'flag',
  });
  const folder = filePath(cli.cwd, options, '--folder');
  const olderFolder = filePath(cli.cwd, options, '--older');
  const product = await readProduct(filePath(cli.cwd, options, '--product'));
  const json = options['--json'] === true;
  const proof = await proveProductInstaller({
    product,
    folder,
    olderFolder,
    onCheck: ({ id, outcome, detail, milliseconds }) => {
      const mark = outcome === 'passed' ? '✓' : outcome === 'failed' ? '✗' : '·';
      const line = `${mark} ${id} (${(milliseconds / 1000).toFixed(1)}s): ${detail}\n`;
      if (json) cli.stderr(line);
      else cli.stdout(line);
    },
  });
  cli.stdout(
    json
      ? `${JSON.stringify(proof)}\n`
      : `${proof.ok ? 'proved' : 'NOT proved'}: the installer of ${proof.tool} ${proof.version} over ${proof.olderVersion}\n`,
  );
  return proof.ok ? 0 : 1;
}

export async function runInstallableReleaseCli(
  args: readonly string[],
  cli: InstallableReleaseCli,
): Promise<number> {
  const [command, ...rest] = args;
  if (args.includes('--help') || args.includes('-h')) {
    cli.stdout(USAGE);
    return 0;
  }
  const commands: Readonly<
    Record<string, (args: string[], cli: InstallableReleaseCli) => Promise<number>>
  > = { seal, verify, prove };
  try {
    const run = command === undefined ? undefined : commands[command];
    if (run === undefined) throw new NodeCliUsageError('a subcommand is required', null);
    return await run(rest, cli);
  } catch (cause) {
    if (cause instanceof NodeCliUsageError) {
      cli.stderr(USAGE);
      return 2;
    }
    if (!(cause instanceof InstallableReleaseError)) throw cause;
    cli.stderr(`${cause.code}: ${cause.message}\n`);
    return 1;
  }
}
