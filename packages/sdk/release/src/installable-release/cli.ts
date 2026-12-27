import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';
import {
  NodeCliUsageError,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import {
  type CliOptions,
  filePath,
  type InstallableReleaseCli,
  readOwner,
  readReleaseDeclaration,
} from './cli-input.ts';
import { identity, newKey, notarize, publish } from './cli-publisher.ts';
import { InstallableReleaseError } from './error.ts';
import { renderProductInstaller } from './installer.ts';
import { proveProductInstaller } from './proof.ts';
import { readReleaseKeys } from './release-secrets.ts';
import { sealInstallableRelease } from './seal.ts';
import { verifyInstallableRelease } from './verify.ts';

const USAGE = `${[
  'Usage: devkit installable seal --product <module> --folder <dir> [--release <release.json>] [--partial] [--unsigned | --key <pem> [--second-key <pem>]] [--sign-with <key id>[,<key id>]] [--json]',
  '       devkit installable verify --product <module> --folder <dir> [--unsigned] [--json]',
  '       devkit installable prove --product <module> --folder <dir> --older <dir> [--json]',
  '       devkit installable script --product <module> --output <install.sh>',
  '       devkit installable notarize --product <module> (--folder <dir> | --path <program, app or dmg>)',
  '       devkit installable publish --product <module> --folder <dir> [--notes <file.md>] [--json]',
  '       devkit installable new-key --product <module>',
  '       devkit installable identity (--import | --forget)',
  '<module> exports `installer` (ProductInstallerDeclaration), or `product` (ProductDescription) when the product has an install.sh of its own; and `release`, what a release holds, unless --release names it.',
  'With `installer` seal writes install.sh, lists the programs itself and refuses a folder without one of them, unless --partial.',
  'seal writes manifest.json, SHA256SUMS and SHA256SUMS.sig. The key is <ID>_RELEASE_SIGNING_KEY (and <ID>_RELEASE_PREVIOUS_KEY while it changes) or the file ~/.config/<id>/release-signing.pem, which new-key makes once.',
  '--sign-with names the keys of the product that sign; one it leaves out is a spare. Every key signs when it is absent.',
  'script writes that install.sh alone, for a program that carries it to update itself.',
  'prove runs install.sh of both releases in clean home folders and needs no key of the product.',
  'notarize waits for Apple. The account is <ID>_NOTARY_KEY, <ID>_NOTARY_KEY_ID and <ID>_NOTARY_ISSUER, or a keychain profile in <ID>_NOTARY_PROFILE or ~/.config/<id>/notary-profile.',
  'publish opens the GitHub Release v<version> of the commit in this checkout, once GitHub holds exactly the sealed files.',
  'identity --import puts APPLE_CERTIFICATE into a keychain of its own on a Mac of a workflow, --forget takes it away.',
  'Exit: 0 done or proved, 1 refused or not proved, 2 invalid arguments.',
].join('\n')}\n`;

const readProduct = async (file: string) => (await readOwner(file)).product;

/** The keys that sign: the files the caller names, or the ones of the product. */
async function keysToSignWith(
  cli: InstallableReleaseCli,
  options: CliOptions,
  id: string,
): Promise<readonly string[]> {
  const named = (['--key', '--second-key'] as const).filter(
    (name) => options[name] !== undefined,
  );
  if (options['--unsigned'] === true) {
    if (named.length > 0 || options['--sign-with'] !== undefined)
      throw new NodeCliUsageError('--unsigned takes no key', null);
    return [];
  }
  if (named.length === 0)
    return await readReleaseKeys({ id, environment: cli.environment, home: cli.home });
  if (options['--key'] === undefined)
    throw new NodeCliUsageError('--second-key needs --key', null);
  return await Promise.all(
    named.map((name) => readFile(filePath(cli.cwd, options, name), 'utf8')),
  );
}

async function seal(args: string[], cli: InstallableReleaseCli): Promise<number> {
  const options = parseFixedNodeReleaseArguments(args, {
    '--product': 'string',
    '--folder': 'string',
    '--release': 'string',
    '--key': 'string',
    '--second-key': 'string',
    '--unsigned': 'flag',
    '--partial': 'flag',
    '--sign-with': 'string',
    '--json': 'flag',
  });
  const folder = filePath(cli.cwd, options, '--folder');
  const module = filePath(cli.cwd, options, '--product');
  const { product, installer, release: exported } = await readOwner(module);
  const release = await readReleaseDeclaration({
    module,
    exported,
    file:
      options['--release'] === undefined ? null : filePath(cli.cwd, options, '--release'),
  });
  const partial = options['--partial'] === true;
  if (partial && !installer)
    throw new NodeCliUsageError('--partial needs a module that exports installer', null);
  const privateKeys = await keysToSignWith(cli, options, product.id);
  const signWith = options['--sign-with'];
  const sealed = await sealInstallableRelease({
    folder,
    ...(installer ? { installer, partial } : { product }),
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

async function script(args: string[], cli: InstallableReleaseCli): Promise<number> {
  const options = parseFixedNodeReleaseArguments(args, {
    '--product': 'string',
    '--output': 'string',
  });
  const file = filePath(cli.cwd, options, '--product');
  const output = filePath(cli.cwd, options, '--output');
  const { product, installer } = await readOwner(file);
  if (!installer)
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      `${file} exports no installer`,
    );
  await writeFileAtomic(output, renderProductInstaller(installer), { mode: 0o755 });
  cli.stdout(`wrote the installer of ${product.id}: ${output}\n`);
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
  const { product, installer } = await readOwner(filePath(cli.cwd, options, '--product'));
  const json = options['--json'] === true;
  const proof = await proveProductInstaller({
    product,
    ...(installer ? { installer } : {}),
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
  > = {
    seal,
    verify,
    prove,
    script,
    notarize,
    publish,
    identity,
    'new-key': newKey,
  };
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
