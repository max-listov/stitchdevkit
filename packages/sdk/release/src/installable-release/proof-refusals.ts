import {
  appendFile,
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { PRODUCT_INSTALLER_EXIT, PRODUCT_RELEASE_FILES } from 'stitchkit/products';
import { fileSha256 } from '../../../src/file-sha256.ts';
import type { Proof } from './proof-bench.ts';
import { Broken, expectRefusal } from './proof-expectations.ts';
import type { ProofHome, ProofRelease } from './proof-home.ts';
import { placeOfCommand } from './proof-return.ts';

const { refused, unverified } = PRODUCT_INSTALLER_EXIT;
/** Homes that try damaged releases side by side: a refusal does not depend on time. */
const HOMES = Math.min(4, availableParallelism());

/** What stands before the name in a line of SHA256SUMS: the digest and two spaces. */
const SUM_LENGTH = 66;

/** The release with one file a byte longer. The other files are the same ones, so it costs that file alone. */
async function damagedCopy(
  proof: Proof,
  release: ProofRelease,
  damaged: string,
): Promise<ProofRelease> {
  const folder = path.join(proof.root, 'damaged', damaged);
  await mkdir(folder, { recursive: true });
  for (const name of await readdir(release.folder)) {
    const changes = name === damaged || name === PRODUCT_RELEASE_FILES.sums;
    await (changes ? copyFile : link)(
      path.join(release.folder, name),
      path.join(folder, name),
    );
  }
  await appendFile(path.join(folder, damaged), '\n');
  return { ...release, folder };
}

async function refusesDamaged(
  proof: Proof,
  home: ProofHome,
  { older, newer, name }: { older: ProofRelease; newer: ProofRelease; name: string },
): Promise<void> {
  const damaged = await damagedCopy(proof, newer, name);
  const refusal = async (what: string) =>
    await expectRefusal(
      home,
      await home.install(damaged),
      [unverified],
      older.version,
      `a release with a damaged ${name}${what}`,
    );
  await refusal('');
  const sums = path.join(damaged.folder, PRODUCT_RELEASE_FILES.sums);
  /* Only the copy of this home is read: its neighbours link the files of the release while it works. */
  const agreeing = await fileSha256(path.join(damaged.folder, name));
  const lines = (await readFile(sums, 'utf8')).split('\n');
  await writeFile(
    sums,
    lines
      .map((line) => (line.slice(SUM_LENGTH) === name ? `${agreeing}  ${name}` : line))
      .join('\n'),
  );
  await refusal(' and checksums changed to match');
}

/** Every file of the release with a byte more, then the checksums made to agree with it. */
export async function damagedFiles(
  proof: Proof,
  older: ProofRelease,
  newer: ProofRelease,
): Promise<string> {
  const sums = await readFile(
    path.join(newer.folder, PRODUCT_RELEASE_FILES.sums),
    'utf8',
  );
  const names = sums
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.slice(SUM_LENGTH));
  const waiting = names.values();
  /* Every home ends before the first failure is told: none is left running in a folder that goes. */
  const homes = await Promise.allSettled(
    Array.from({ length: Math.min(HOMES, names.length) }, async () => {
      const home = await proof.homeWith(older);
      for (const name of waiting)
        await refusesDamaged(proof, home, { older, newer, name });
    }),
  );
  for (const home of homes) if (home.status === 'rejected') throw home.reason;
  return `refused with each of ${names.length} files damaged, checksums changed to match or not`;
}

/** The checksums signed with a key the product does not name. */
export async function foreignSignature(
  proof: Proof,
  home: ProofHome,
  newer: ProofRelease,
  kept: string,
): Promise<string> {
  const file = path.join(newer.folder, PRODUCT_RELEASE_FILES.signature);
  const own = await readFile(file);
  const sums = await readFile(path.join(newer.folder, PRODUCT_RELEASE_FILES.sums));
  await writeFile(file, proof.signedByAnother(sums));
  try {
    return await expectRefusal(
      home,
      await home.install(newer),
      [unverified],
      kept,
      'a release signed with another key',
    );
  } finally {
    await writeFile(file, own);
  }
}

/** What a person keeps under the name of the command: it starts, and it is no command of the product. */
const OWN_SCRIPT = '#!/bin/sh\necho "a script of my own"\n';

/** A file and a link of the person who owns the home, in the place of the command. */
export async function foreignCommand(
  proof: Proof,
  older: ProofRelease,
  newer: ProofRelease,
): Promise<string> {
  const { home, command } = await placeOfCommand(proof, older);
  const elsewhere = path.join(home.root, 'my-script');
  await writeFileAtomic(elsewhere, OWN_SCRIPT, { mode: 0o755 });
  let reason = '';
  for (const own of ['file', 'link']) {
    await rm(command, { force: true });
    if (own === 'file') await writeFileAtomic(command, OWN_SCRIPT, { mode: 0o755 });
    else await symlink(elsewhere, command);
    const what = `a ${own} of somebody else in the place of the command`;
    reason = await expectRefusal(home, await home.install(newer), [refused], null, what);
    const left = await lstat(command);
    if (
      left.isSymbolicLink() !== (own === 'link') ||
      (await readFile(command, 'utf8')) !== OWN_SCRIPT
    )
      throw new Broken(`${what} is not what it was after the refusal`);
  }
  return reason;
}
