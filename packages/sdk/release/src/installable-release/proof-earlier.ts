import { mkdir, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { shellQuote } from '../../../src/shell-quote.ts';
import type { ProductInstallerDeclaration } from './installer.ts';
import type { Proof } from './proof-bench.ts';
import { Broken, expectDone, expectRefusal, said } from './proof-expectations.ts';
import type { ProofRelease } from './proof-home.ts';
import { installerPartsHere } from './proof-machine.ts';
import { placeOfCommand } from './proof-return.ts';

const script = (...lines: string[]) => `#!/bin/sh\n${lines.join('\n')}\n`;

/**
 * An installation the product describes in `earlier`: a command that answers `--version` with its help. It is
 * updated and returns as it was, twice. The same script over another folder is somebody else's.
 */
export async function earlierInstallation(
  proof: Proof,
  installer: ProductInstallerDeclaration | undefined,
  older: ProofRelease,
  newer: ProofRelease,
): Promise<string> {
  const parts = installerPartsHere(installer);
  if (parts?.earlier === undefined)
    return 'the product describes no earlier installation for this computer, so there is nothing to judge';
  const { earlier, settle = [], settleEarlier } = parts;
  const { home, command, program } = await placeOfCommand(proof, older);
  const link = path.join(home.root, '.local/share', proof.product.id, earlier.link);
  const leadsTo = earlier.leadsTo
    .replace('{version}', older.version)
    .replace('*', '0123456789ab');
  const folder = path.join(path.dirname(link), leadsTo);
  await mkdir(folder, { recursive: true });
  await symlink(leadsTo, link);
  /* The older release plays the earlier one: it hears its own word for `settle` under the name of that time. */
  const settles = settleEarlier
    ? [
        `if [ "$*" = ${shellQuote(settleEarlier.join(' '))} ]; then set -- ${settle.map(shellQuote).join(' ')}; fi`,
      ]
    : [];
  await writeFileAtomic(
    path.join(folder, 'command'),
    script(
      'if [ "$1" = --version ]; then echo "usage: command <subcommand>"; exit 0; fi',
      ...settles,
      `exec ${shellQuote(program)} "$@"`,
    ),
    { mode: 0o755 },
  );
  const foreign = script(`exec ${shellQuote(path.join(folder, 'command'))} "$@"`);
  await writeFileAtomic(command, foreign, { mode: 0o755 });
  const what = 'a script that leads past the link of the earlier installation';
  await expectRefusal(home, await home.install(newer), [2], null, what);

  const own = script(`exec ${shellQuote(path.join(link, 'command'))} "$@"`);
  await writeFileAtomic(command, own, { mode: 0o755 });
  await expectDone(home, await home.install(newer), newer, 'updated', older.version);
  for (const time of ['the first', 'the second']) {
    const run = await home.previous();
    if (run.exitCode !== 0) throw new Broken(`${time} return: ${said(run)}`);
    if (run.report?.action !== 'returned' || run.report.toVersion !== older.version)
      throw new Broken(`${time} return did not report a return to ${older.version}`);
    if ((await readFile(command, 'utf8')) !== own)
      throw new Broken(`after ${time} return the command is not what it was`);
    await expectDone(home, await home.previous(), newer, 'returned', older.version);
  }
  return `${older.version} in ${earlier.link} → ${newer.version}, and it returns as it was`;
}
