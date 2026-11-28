import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runNodeWorkload } from '../../src/run/workload.ts';

/** Execute the installed multicall guard with a disposable node declaration. */
export async function runInstalledWorkloadGuard(input: {
  root: string;
  executable: string;
}) {
  const root = path.join(input.root, 'installed-guard-fixture');
  await mkdir(root);
  const profileFile = path.join(root, 'profile.json');
  await Promise.all([
    writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'node-example',
        environment: 'production',
        stateRoot: path.join(root, 'admissions'),
      }),
    ),
    writeFile(
      path.join(root, 'run-envelope.json'),
      JSON.stringify({
        schema: 'node-run-envelope/v2',
        policy: {
          budget: { memoryMb: 256, cpuPercent: 100, scratchMb: 8 },
          concurrentRuns: 1,
          placement: { manager: 'system', slice: 'system.slice' },
        },
      }),
    ),
  ]);
  return runNodeWorkload({
    label: 'installed-guard',
    mode: 'disposable',
    profileFile,
    guardCommand: [input.executable],
    executable: '/bin/bash',
    args: ['-c', "printf '\\000\\200\\377'; printf error >&2"],
    cwd: root,
    scratchRoot: root,
    timeoutMs: 10_000,
    maxOutputBytes: 65_536,
  });
}
