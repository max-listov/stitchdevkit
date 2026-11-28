import path from 'node:path';
import { runEpochCli } from 'stitchdevkit/release/epochs';
import { releaseProject } from './project-config';

/**
 * The project's epoch commands: `bun scripts/release/epoch.ts status | check | context | open | due | init`.
 * Exit codes: 0 done, 1 refused (a mismatch, an unconfirmed reset, the node said no),
 * 2 not runnable (arguments, a journal that cannot be read, no active epoch), 10 from `due` — due.
 *
 * Logs the node does not own (such as nginx outside node-owned logging) and the project's script
 * with its numbers are declared once in the project's release declaration, field `epochs`:
 * `epochs: { extraLogs: [{ id, kind: 'app' | 'nginx-access' | 'nginx-error', path, rotations? }], probe: 'scripts/epoch-probe.ts' }`.
 * The same `epochs` is read by the `epoch` command of the shared runner.
 */
process.exitCode = await runEpochCli({
  project: releaseProject,
  projectRoot: path.resolve(import.meta.dir, '../..'),
  args: Bun.argv.slice(2),
});
