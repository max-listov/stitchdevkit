import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { shellQuote } from '../../../src/shell-quote.ts';
import type { Proof } from './proof-bench.ts';
import { Broken, expectDone, said } from './proof-expectations.ts';
import type { ProofHome, ProofRelease } from './proof-home.ts';

/** There and back: the version before, and the newer one again. */
async function returned(home: ProofHome, older: ProofRelease, newer: ProofRelease) {
  await expectDone(home, await home.previous(), older, 'returned', newer.version);
  await expectDone(home, await home.previous(), newer, 'returned', older.version);
}

/** A clean home and the place the command takes in it, with the program of a release installed elsewhere. */
export async function placeOfCommand(proof: Proof, release: ProofRelease) {
  const elsewhere = await proof.homeWith(release);
  const program = await elsewhere.command();
  if (program === null) throw new Broken('the command is in no bin folder of the home');
  const home = await proof.home();
  const command = path.join(home.root, path.relative(elsewhere.root, program));
  await mkdir(path.dirname(command), { recursive: true });
  return { home, command, program };
}

/**
 * Over a command that is a script for Bun, started by ssh or a window: Bun is in the home and not on the PATH. A
 * stand-in plays Bun, so the proof does not depend on the one that runs it.
 */
async function returnsToAScriptForBun(
  proof: Proof,
  older: ProofRelease,
  newer: ProofRelease,
) {
  const { home, command, program } = await placeOfCommand(proof, older);
  const bun = path.join(home.root, '.bun/bin/bun');
  await mkdir(path.dirname(bun), { recursive: true });
  await writeFileAtomic(bun, `#!/bin/sh\nshift\nexec ${shellQuote(program)} "$@"\n`, {
    mode: 0o755,
  });
  await writeFileAtomic(command, '#!/usr/bin/env bun\n', { mode: 0o755 });
  await home.seesOnlyTheSystem();
  await expectDone(home, await home.install(newer), newer, 'updated', older.version);
  /* The command itself still needs Bun on the PATH, as it did before: only the report can tell that it is back. */
  const back = await home.previous();
  if (back.exitCode !== 0 || back.report?.toVersion !== older.version)
    throw new Broken(`a return to a script for Bun: ${said(back)}`);
  await expectDone(home, await home.previous(), newer, 'returned', older.version);
}

/**
 * The version before returns, and once more goes forward: over a release of this installer in `updated`,
 * and over a command an installation of another kind left, which is what a machine has when its product
 * comes to this installer. An installer that offers no return is not judged, and the detail says so.
 */
export async function returns(
  proof: Proof,
  updated: ProofHome,
  older: ProofRelease,
  newer: ProofRelease,
): Promise<string> {
  if (!(await readFile(newer.installer, 'utf8')).includes('--previous'))
    return 'install.sh offers no --previous, so there is nothing to judge';
  await returned(updated, older, newer);
  const { home, command, program } = await placeOfCommand(proof, older);
  await writeFileAtomic(command, `#!/bin/sh\nexec '${program}' "$@"\n`, { mode: 0o755 });
  await expectDone(home, await home.install(newer), newer, 'updated', older.version);
  await returned(home, older, newer);
  await returnsToAScriptForBun(proof, older, newer);
  return `${newer.version} → ${older.version} → ${newer.version}, over a release, over a command of another installation and over a script for Bun where Bun is not on the PATH`;
}
