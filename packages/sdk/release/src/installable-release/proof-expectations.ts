import { PRODUCT_INSTALLER_EXIT } from 'stitchkit/products';
import type { InstallerRun, ProofHome, ProofRelease } from './proof-home.ts';

const { done } = PRODUCT_INSTALLER_EXIT;

/** The installer did something else than the contract says; the message is what it did. */
export class Broken extends Error {}

export function said(run: InstallerRun): string {
  return `exit ${run.exitCode ?? 'by a signal'}${run.reason === '' ? '' : `: ${run.reason}`}`;
}

/** The state of the machine is what counts; what the installer says about it comes second. */
export async function expectVersion(
  home: ProofHome,
  version: string | null,
  after: string,
) {
  const observed = await home.version();
  if (observed !== version)
    throw new Broken(
      `${after}, the command answers ${observed ?? 'nothing'}, not ${version ?? 'nothing'}`,
    );
}

export async function expectDone(
  home: ProofHome,
  run: InstallerRun,
  release: ProofRelease,
  action: 'installed' | 'updated' | 'noop' | 'returned',
  fromVersion: string | null,
): Promise<string> {
  if (run.exitCode !== done) throw new Broken(said(run));
  if (run.report === null)
    throw new Broken('the last line of stdout is not a report of the contract');
  const { report } = run;
  if (
    report.action !== action ||
    report.fromVersion !== fromVersion ||
    report.toVersion !== release.version
  )
    throw new Broken(
      `it reported ${report.action} ${report.fromVersion ?? 'nothing'} → ${report.toVersion}, expected ${action} ${fromVersion ?? 'nothing'} → ${release.version}`,
    );
  if ((await home.command()) === null)
    throw new Broken(
      'it reported success, and the command is in no bin folder of the home',
    );
  await expectVersion(home, release.version, 'after a reported success');
  return `${report.action} ${report.fromVersion ?? 'nothing'} → ${report.toVersion}`;
}

export async function expectRefusal(
  home: ProofHome,
  run: InstallerRun,
  codes: readonly number[],
  /** The version that has to answer afterwards, or null where none did. */
  kept: string | null,
  what: string,
): Promise<string> {
  if (run.exitCode === done) throw new Broken(`${what} was installed`);
  if (run.exitCode === null || !codes.includes(run.exitCode))
    throw new Broken(`${what}: ${said(run)}; expected exit ${codes.join(' or ')}`);
  if (run.reason === '') throw new Broken(`${what}: refused without a reason on stderr`);
  await expectVersion(home, kept, `after the refusal of ${what}`);
  return run.reason;
}
