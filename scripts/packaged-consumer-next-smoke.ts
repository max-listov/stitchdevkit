import { chmod, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { installedDependency } from '../packages/sdk/src/installed-dependency.ts';
import { runPackagedCommand } from './packaged-command.ts';

/** One shell probe of the printed Next command: it verifies a suite or refuses within seconds. */
const NEXT_COMMAND_TIMEOUT_MS = 120_000;

/** Execute exactly the installed updater's Next, including isolated-bin failure controls. */
export async function verifyPackagedConsumerNext(input: {
  consumerRoot: string;
  commands: string[];
  expectedVersion: string;
}): Promise<void> {
  if (input.commands.length !== 1)
    throw new Error(
      'Packed smoke requires the verifier-only Next of its script-free consumer',
    );
  const command = input.commands[0];
  if (!command) throw new Error('Packed updater did not provide its verifier command');
  const bin = path.join(input.consumerRoot, 'node_modules/.bin/devkit-verify');
  const authorEntry = path.join(
    input.consumerRoot,
    'node_modules/stitchdevkit/src/consumer-verify-cli.ts',
  );
  // Qualify the public JS bin independently of any retained author source.
  await rm(authorEntry, { force: true });
  const run = () =>
    runPackagedCommand(
      ['/bin/sh', '-c', command],
      input.consumerRoot,
      NEXT_COMMAND_TIMEOUT_MS,
    );
  const refusal = (
    detail: string,
    result: Awaited<ReturnType<typeof runPackagedCommand>>,
  ) =>
    new Error(
      `${detail}\ncommand: ${command}\nexit: ${result.exitCode}\nstdout: ${result.stdout.slice(0, 8192)}\nstderr: ${result.stderr.slice(0, 8192)}`,
    );
  const verified = await run();
  if (verified.exitCode !== 0) throw refusal('Packed updater Next failed', verified);
  if (
    z.object({ version: z.string() }).parse(JSON.parse(verified.stdout)).version !==
    input.expectedVersion
  )
    throw new Error('Packed updater Next verified another release');

  const forged = path.join(input.consumerRoot, 'forged-bin');
  const marker = path.join(input.consumerRoot, 'forged-verifier-ran');
  await mkdir(forged);
  const fake = path.join(forged, 'devkit-verify');
  await writeFile(fake, '#!/bin/sh\nprintf forged > forged-verifier-ran\n');
  await chmod(fake, 0o755);
  await rename(bin, `${bin}.held`);
  try {
    const refused = await runPackagedCommand(
      [
        '/bin/sh',
        '-c',
        'PATH="$1:$PATH"; export PATH; /bin/sh -c "$2"',
        'next-bin-control',
        forged,
        command,
      ],
      input.consumerRoot,
      NEXT_COMMAND_TIMEOUT_MS,
    );
    if (
      refused.exitCode === 0 ||
      !refused.stderr.includes('devkit-verify') ||
      (await Bun.file(marker).exists())
    )
      throw refusal(
        'Missing local verifier did not refuse independently of ambient PATH',
        refused,
      );
  } finally {
    await rename(`${bin}.held`, bin);
  }

  // The package manager decides where the tool's StitchKit lives; the SDK's own lookup finds it.
  const tool = await installedDependency(
    'stitchkit',
    path.join(input.consumerRoot, 'node_modules/stitchdevkit'),
  );
  if (!tool) throw new Error('Packed consumer has no installed tool StitchKit');
  const hidden: string[] = [];
  try {
    let provider: typeof tool | undefined = tool;
    while (provider) {
      const dependency = provider.root;
      if (
        hidden.length >= 32 ||
        hidden.includes(dependency) ||
        !dependency.startsWith(`${input.consumerRoot}/node_modules/`)
      )
        throw new Error('Packed dependency absence control escaped its consumer');
      await rename(dependency, `${dependency}.held`);
      hidden.push(dependency);
      provider = await installedDependency(
        'stitchkit',
        path.join(input.consumerRoot, 'node_modules/stitchdevkit'),
      );
    }
    const refused = await run();
    if (refused.exitCode === 0 || !refused.stderr.includes('stitchkit'))
      throw refusal(
        `Next silently installed or bypassed all ${hidden.length} missing runtime providers`,
        refused,
      );
  } finally {
    for (const dependency of hidden.reverse())
      await rename(`${dependency}.held`, dependency);
  }

  // An existing broken nearest install must refuse even when an outer copy is healthy.
  await rename(tool.root, `${tool.root}.held`);
  try {
    await symlink(path.join(input.consumerRoot, 'absent-stitchkit'), tool.root);
    const refused = await run();
    if (refused.exitCode === 0 || !refused.stderr.includes('stitchkit'))
      throw refusal('Next bypassed a broken nearest runtime dependency', refused);
  } finally {
    await rm(tool.root, { force: true });
    await rename(`${tool.root}.held`, tool.root);
  }

  const inventory = path.join(
    input.consumerRoot,
    'node_modules/stitchdevkit/lib/package-imports.json',
  );
  await rename(inventory, `${inventory}.held`);
  try {
    const refused = await run();
    if (
      refused.exitCode === 0 ||
      !refused.stderr.includes('devkit-package-import-inventory-unavailable')
    )
      throw refusal('Packed Next did not refuse its missing import inventory', refused);
  } finally {
    await rename(`${inventory}.held`, inventory);
  }

  const receipt = path.join(input.consumerRoot, '.devkit/dependencies.json');
  const bytes = await readFile(receipt);
  await writeFile(receipt, 'invalid-receipt-control');
  try {
    const refused = await run();
    if (refused.exitCode === 0 || !refused.stderr.includes('receipt-layout'))
      throw refusal('Packed Next did not refuse invalid receipt JSON', refused);
  } finally {
    await writeFile(receipt, bytes);
  }
}
