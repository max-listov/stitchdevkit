import { chmod, cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProductReleaseManifest } from 'stitchkit/products';
import {
  ambientEnvironmentWith,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { presenceOf } from '../../../src/fs-presence.ts';
import { shellQuote } from '../../../src/shell-quote.ts';
import { installerProgramName, type ProductInstallerDeclaration } from './installer.ts';
import type { Proof } from './proof-bench.ts';
import { Broken, expectRefusal } from './proof-expectations.ts';
import type { ProofRelease } from './proof-home.ts';
import { installerPartsHere } from './proof-machine.ts';

const MARK = 'changed by the proof of the installer';
const REASON = 'The proof broke this version after it had changed the data.';
/** What the changed version leaves in a folder; a file it overwrites. */
const MARK_FILE = 'changed-by-the-proof';

async function tar(args: readonly string[]): Promise<void> {
  const outcome = await runFiniteCommand({
    argv: ['tar', ...args],
    environment: ambientEnvironmentWith({}),
    stdin: new Uint8Array(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 5 * 60_000,
  });
  if (outcome.exitCode !== 0)
    throw new Error(
      `tar ${args[0]} failed: ${commandText(outcome, 'stderr', { trim: true, invalid: 'replace' })}`,
    );
}

/** What stands in place of the program: it spoils the data when it is asked to settle, and is the program otherwise. */
function spoiler(input: {
  readonly settle: readonly string[];
  readonly paths: readonly string[];
  readonly program: string;
  readonly onBun: boolean;
}): string {
  const spoil = [
    ...input.paths.flatMap((place) => {
      const at = `"$HOME"/${shellQuote(place)}`;
      return [
        `mkdir -p "$(dirname ${at})"`,
        `if [ -d ${at} ]; then echo '${MARK}' >${at}/${MARK_FILE}; else echo '${MARK}' >${at}; fi`,
      ];
    }),
    `echo '${REASON}' >&2`,
    'exit 1',
  ].join('\n');
  const settle = input.settle.join(' ');
  if (!input.onBun)
    return `#!/bin/sh\nif [ "$*" = ${shellQuote(settle)} ]; then\n${spoil}\nfi\nexec ${shellQuote(input.program)} "$@"\n`;
  return `const args = process.argv.slice(2);
const cmd = args.join(' ') === ${JSON.stringify(settle)}
  ? ['/bin/sh', '-c', ${JSON.stringify(spoil)}]
  : [process.execPath, '--config=/dev/null', '--no-env-file', '--no-install', ${JSON.stringify(input.program)}, ...args];
process.exit(Bun.spawnSync(cmd, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }).exitCode);
`;
}

/** The mark of the changed version in a place, wherever it left it. */
async function isSpoiled(place: string): Promise<boolean> {
  for (const file of [place, path.join(place, MARK_FILE)]) {
    const read = await presenceOf(() => readFile(file));
    if (read.status === 'ok' && read.value.includes(MARK)) return true;
  }
  return false;
}

/**
 * A version that changes the data of the product and then does not start: the version before it is back, and so are
 * its data. The program of the release is replaced by one that spoils every place the product names.
 */
export async function changedData(
  proof: Proof,
  installer: ProductInstallerDeclaration | undefined,
  older: ProofRelease,
  newer: ProofRelease,
  manifest: ProductReleaseManifest,
): Promise<string> {
  const parts = installerPartsHere(installer);
  if (parts?.data === undefined)
    return 'the product names no `data`, so a version that changes them and fails leaves them changed';
  const { entry, settle = [], data } = parts;
  const name = installerProgramName(parts, parts.system, newer.version);
  const folder = path.join(proof.root, 'changes-data');
  await cp(newer.folder, folder, { recursive: true });
  const whole = path.join(proof.root, 'whole-program');
  await mkdir(whole);
  const program = path.join(whole, entry ?? name);
  const spoiled = spoiler({
    settle,
    paths: data.paths,
    program,
    onBun: parts.bun !== undefined,
  });
  if (entry === undefined) {
    await rename(path.join(folder, name), program);
    await chmod(program, 0o755);
    await writeFile(path.join(folder, name), spoiled);
  } else {
    const tree = path.join(proof.root, 'changes-data-tree');
    await mkdir(tree);
    for (const into of [whole, tree])
      await tar(['-xzf', path.join(folder, name), '-C', into]);
    await writeFile(path.join(tree, entry), spoiled);
    await tar(['-czf', path.join(folder, name), '-C', tree, '.']);
  }
  const broken = await proof.release('changes-data-sealed', folder, manifest);
  const home = await proof.homeWith(older);
  const reason = await expectRefusal(
    home,
    await home.install(broken),
    [1],
    older.version,
    `${newer.version} that changes the data and does not start`,
  );
  if (!reason.includes(REASON) || !reason.endsWith('is back and runs.'))
    throw new Broken(`the update ended in another way: ${reason}`);
  for (const place of data.paths)
    if (await isSpoiled(path.join(home.root, place)))
      throw new Broken(`${place} is still what ${newer.version} made of it`);
  return `${newer.version} changed ${data.paths.join(', ')} and did not start; ${older.version} is back with its own`;
}
