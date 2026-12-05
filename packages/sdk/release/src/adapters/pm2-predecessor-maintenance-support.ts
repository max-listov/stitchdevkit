import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest, fileSha256 } from '../../../src/index.ts';
import {
  readPm2DaemonVersion,
  resolvePm2RpcPackage,
} from '../host-apps/pm2/pm2-rpc-read.ts';
import type { Pm2ManagerScope } from '../host-apps/pm2/scope.ts';
import {
  pm2SysmonitRemediation,
  pm2VersionHasSysMetrics,
  readPm2SysmonitConfig,
} from '../supervisor/pm2-sysmonit.ts';

const VersionSchema = z.enum(['7.0.3', '7.0.4', '7.1.2']);
const ContractDigests = {
  '7.0.3': 'cd4a4e21dc2347d33b405965a91fc51de8f94b9fcf50348cbb6e175abfb390c4',
  '7.0.4': '4785347c72a1310baacb957cda32c2bab50f4e9c6473bf97158a9eb06093f235',
  /*
   * Audited against 7.0.4: `restart <id> --kill-timeout` without `--update-env` takes the same
   * branch (the new shell-env filter applies only with `--update-env`), the kill sequence now
   * forgets its tree pids after it, and the rest is pidusage, log reload and systemd stop.
   */
  '7.1.2': 'cfb4a92aa5fc827e66fbd7f1c52956ce6fde075d8a2f2afbe6ab51976182d274',
};
const ContractFiles = [
  'bin/pm2',
  'lib/binaries/CLI.js',
  'lib/API.js',
  'lib/God/ActionMethods.js',
  'lib/God/Methods.js',
  'lib/Utility.js',
  'constants.js',
  'lib/Daemon.js',
  'lib/tools/Config.js',
  'lib/API/schema.json',
];

/** An audited stock CLI and matching daemon are required before its atomic restart contract is used. */
export async function verifyPm2MaintenanceSourceContract(root: string) {
  const metadata = z
    .object({ name: z.literal('pm2'), version: VersionSchema })
    .parse(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')));
  const hashes: Record<string, string> = {};
  for (const file of ContractFiles)
    hashes[file] = await fileSha256(path.join(root, file));
  const sourceDigest = canonicalDigest(hashes);
  if (sourceDigest !== ContractDigests[metadata.version])
    throw new Error('pm2-maintenance-supported-source-contract-unproven');
  return { version: metadata.version, sourceDigest };
}

export async function maintenanceSupport(scope: Pm2ManagerScope) {
  const root = await resolvePm2RpcPackage();
  const executable = await realpath(path.join(root, 'bin/pm2'));
  const source = await verifyPm2MaintenanceSourceContract(root);
  const version = await readPm2DaemonVersion({ ...scope, executable });
  if (version !== source.version)
    throw new Error('pm2-maintenance-cli-daemon-version-mismatch');
  const sysmonit = pm2VersionHasSysMetrics(source.version)
    ? await readPm2SysmonitConfig(scope.managerScope)
    : null;
  if (sysmonit !== null && sysmonit.status !== 'disabled') {
    console.warn(
      `⚠ PM2 ${source.version} SysMetrics is active in ${scope.managerScope} (${sysmonit.status}); its 30s df/mount probes share the application cgroup and can trigger post-stop cgroup-unknown-member refusals. Disable with: ${pm2SysmonitRemediation(scope.managerScope)}`,
    );
  }
  return { executable, ...source };
}
