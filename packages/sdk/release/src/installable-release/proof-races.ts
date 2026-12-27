import path from 'node:path';
import { PRODUCT_INSTALLER_EXIT } from 'stitchkit/products';
import type { Proof } from './proof-bench.ts';
import { Broken, expectVersion, said } from './proof-expectations.ts';
import type { ProofRelease } from './proof-home.ts';
import { environmentWithRacingMkdir } from './racing-mkdir.ts';

const { done, refused } = PRODUCT_INSTALLER_EXIT;
/** Two installers started together meet in most rounds; one with a lock is caught within these. */
const SIMULTANEOUS_ROUNDS = 5;
/**
 * When an update is stopped: the moment its command is gone from the disk, if it ever is, and at
 * these parts of the shortest installation seen. A time alone misses a gap of a fraction of a second
 * on a loaded machine, and an installer that removes the old command first passed for a safe one.
 */
const INTERRUPTION_POINTS = ['command-gone', 0.5, 0.25, 0.75] as const;

/** An update stopped half way leaves a command that works, and a killed one does not keep the next out. */
export async function interruption(
  proof: Proof,
  older: ProofRelease,
  newer: ProofRelease,
): Promise<string> {
  let home = await proof.homeWith(older);
  let interrupted = 0;
  for (const point of INTERRUPTION_POINTS) {
    const run = await home.install(
      newer,
      point === 'command-gone'
        ? { stopWhenCommandGone: true }
        : { stopAfter: { milliseconds: proof.shortest * point, signal: 'SIGTERM' } },
    );
    const observed = await home.version();
    if (observed !== older.version && observed !== newer.version)
      throw new Broken(
        `stopped ${point === 'command-gone' ? 'while its command was gone from the disk' : `at ${Math.round(point * 100)}% of an installation`}, it left a command that answers ${observed ?? 'nothing'}`,
      );
    if (run.exitCode !== done) interrupted += 1;
    if (observed === newer.version) home = await proof.homeWith(older);
  }
  if (interrupted === 0)
    throw new Broken(
      'every installation ended before it could be stopped: nothing is proved',
    );
  /* Killed outright it cleans nothing up, so what is judged is that the next one is not stuck. */
  await home.install(newer, {
    stopAfter: { milliseconds: proof.shortest / 2, signal: 'SIGKILL' },
  });
  const next = await home.install(newer);
  if (next.exitCode !== done)
    throw new Broken(
      `after an installation was killed, the next one ended with ${said(next)}`,
    );
  await expectVersion(
    home,
    newer.version,
    'after the installation that followed a killed one',
  );
  return `stopped ${interrupted} times, the command kept working; the installation after a killed one is done`;
}

/** Of two installations started together one is refused. */
export async function simultaneous(proof: Proof, newer: ProofRelease): Promise<string> {
  const environment = await environmentWithRacingMkdir(
    path.join(proof.root, 'programs'),
    proof.environment,
  );
  for (let round = 1; round <= SIMULTANEOUS_ROUNDS; round += 1) {
    const home = await proof.home(environment);
    const runs = await Promise.all([home.install(newer), home.install(newer)]);
    const winner = runs.find((run) => run.exitCode === done);
    if (winner === undefined)
      throw new Broken(`neither of two installed: ${runs.map(said).join('; ')}`);
    await expectVersion(home, newer.version, 'after two installations at once');
    const other = runs.find((run) => run !== winner);
    if (other?.exitCode === refused) {
      if (other.reason === '')
        throw new Broken('the second of two was refused without a reason on stderr');
      return other.reason;
    }
    if (other?.exitCode !== done)
      throw new Broken(
        `the second of two ended with ${other ? said(other) : 'nothing'}, expected exit ${refused}`,
      );
    if (runs.every((run) => run.report?.action !== 'noop'))
      throw new Broken(
        'two installations ran at the same time and both installed; a folder made with the mkdir command is no lock where mkdir is of uutils (Ubuntu 26.04), a file the shell itself creates under `set -C` is',
      );
    /* One had ended before the other looked; only a refusal proves the lock. */
  }
  throw new Broken(
    `in ${SIMULTANEOUS_ROUNDS} rounds of two at once none was refused with exit ${refused}`,
  );
}
