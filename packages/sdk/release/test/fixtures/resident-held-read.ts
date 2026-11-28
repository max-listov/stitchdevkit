import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HostAppsProfileSchema } from '../../src/host-apps/profile.ts';
import { runResidentNodeReadService } from '../../src/node/resident/node-read-run.ts';
import { createInstalledRuntimeOwner } from '../../src/runtime/owner/installed-owner.ts';

const root = process.argv[2];
if (!root) throw new Error('fixture root required');

if (process.argv[3] === '--manager-child') {
  const stopped = new Promise<void>((resolve) => {
    const held = setInterval(() => {}, 60_000);
    process.once('SIGTERM', () => {
      clearInterval(held);
      resolve();
    });
  });
  // The parent can cancel as soon as it sees this PID: cleanup must already be listening.
  await writeFile(path.join(root, 'manager.pid'), String(process.pid));
  await stopped;
  await writeFile(path.join(root, 'manager-stopped'), 'cancelled');
} else {
  const owner = await createInstalledRuntimeOwner({
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'pm2',
      nodeId: 'fixture-node',
      environment: 'production',
      stateRoot: root,
      pm2Command: path.join(root, 'pm2'),
      observedScopes: {
        pm2: [{ managerScope: root, osUid: process.getuid?.() ?? 501 }],
      },
    }),
    platform: 'darwin',
    bootId: async () => 'fixture-boot',
  });
  const unused = async () => {
    throw new Error('unused observation handler');
  };
  process.exitCode = await runResidentNodeReadService({
    socketPath: path.join(root, 'resident.sock'),
    runtimeOwner: owner,
    /* Every caller passes, and none holds `dev-stand-pin`: the held read never lists pin grants. */
    runtimeAccess: Object.assign(() => {}, { grantedTargets: () => [] }),
    handlers: {
      snapshot: unused,
      failures: unused,
      targets: unused,
      observations: unused,
      plane: unused,
      ports: unused,
      routes: unused,
      databases: unused,
      publications: unused,
      receipt: unused,
      log: unused,
    },
  });
}
