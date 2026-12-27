import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { checkoutCommands } from '../library/commands.ts';
import {
  NodeCliUsageError,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import { filePath, type InstallableReleaseCli, readOwner } from './cli-input.ts';
import { installerProgramName, readInstallerDeclaration } from './installer.ts';
import { notarizeRelease } from './notarize.ts';
import { publishInstallableRelease } from './publish.ts';
import { createReleaseKey } from './release-secrets.ts';
import { forgetSigningIdentity, importSigningIdentity } from './signing-identity.ts';

/* The commands of `devkit installable` that need what only the publisher has: a key, Apple, GitHub. */

export async function notarize(
  args: string[],
  cli: InstallableReleaseCli,
): Promise<number> {
  const options = parseFixedNodeReleaseArguments(args, {
    '--product': 'string',
    '--folder': 'string',
    '--path': 'string',
  });
  const { product, installer } = await readOwner(filePath(cli.cwd, options, '--product'));
  if ((options['--folder'] === undefined) === (options['--path'] === undefined))
    throw new NodeCliUsageError('notarize takes --folder or --path', null);
  const paths: string[] = [];
  if (options['--path'] !== undefined) paths.push(filePath(cli.cwd, options, '--path'));
  else {
    const declared = installer && readInstallerDeclaration(installer);
    const systems = declared?.systems.filter((name) => name.startsWith('darwin-')) ?? [];
    const parts = declared && systems[0] && declared.partsOf(systems[0]);
    if (!parts || parts.entry !== undefined || parts.program.includes('{version}'))
      throw new NodeCliUsageError(
        '--folder is for Mac programs that installer names without a version; let Apple check what an archive holds with --path before it is packed',
        null,
      );
    const folder = filePath(cli.cwd, options, '--folder');
    for (const system of systems)
      paths.push(path.join(folder, installerProgramName(parts, system, '')));
  }
  await notarizeRelease({
    id: product.id,
    paths,
    environment: cli.environment,
    home: cli.home,
  });
  cli.stdout(`notarized: ${paths.map((file) => path.basename(file)).join(', ')}\n`);
  return 0;
}

export async function publish(
  args: string[],
  cli: InstallableReleaseCli,
): Promise<number> {
  const options = parseFixedNodeReleaseArguments(args, {
    '--product': 'string',
    '--folder': 'string',
    '--notes': 'string',
    '--json': 'flag',
  });
  const { product, installer } = await readOwner(filePath(cli.cwd, options, '--product'));
  const json = options['--json'] === true;
  const published = await publishInstallableRelease({
    root: cli.cwd,
    folder: filePath(cli.cwd, options, '--folder'),
    product,
    ...(installer ? { installer } : {}),
    ...(options['--notes'] === undefined
      ? {}
      : { notes: await readFile(filePath(cli.cwd, options, '--notes'), 'utf8') }),
    commands: checkoutCommands(cli.cwd),
    say: (line) => (json ? cli.stderr : cli.stdout)(`${line}\n`),
    platform: process.platform,
  });
  cli.stdout(
    json
      ? `${JSON.stringify({ tool: product.id, ...published })}\n`
      : `published ${product.id} ${published.version}: https://github.com/${product.repository}/releases/tag/${published.tag}\n`,
  );
  return 0;
}

export async function newKey(
  args: string[],
  cli: InstallableReleaseCli,
): Promise<number> {
  const options = parseFixedNodeReleaseArguments(args, { '--product': 'string' });
  const { product } = await readOwner(filePath(cli.cwd, options, '--product'));
  const { file, publicKey } = await createReleaseKey({
    id: product.id,
    environment: cli.environment,
    home: cli.home,
  });
  cli.stdout(
    `The private key is in ${file}. Keep a copy in a safe place.\nFor publicKeys of the product:\n${publicKey}`,
  );
  return 0;
}

export async function identity(
  args: string[],
  cli: InstallableReleaseCli,
): Promise<number> {
  const options = parseFixedNodeReleaseArguments(args, {
    '--import': 'flag',
    '--forget': 'flag',
  });
  if ((options['--import'] === true) === (options['--forget'] === true))
    throw new NodeCliUsageError('identity takes --import or --forget', null);
  if (options['--forget'] === true) {
    await forgetSigningIdentity({ environment: cli.environment });
    cli.stdout('the signing identity is gone\n');
    return 0;
  }
  const imported = await importSigningIdentity({ environment: cli.environment });
  cli.stdout(
    `signs as ${imported.identity}${imported.notaryKey === null ? '' : `; the key for Apple is ${imported.notaryKey}`}\n`,
  );
  return 0;
}
