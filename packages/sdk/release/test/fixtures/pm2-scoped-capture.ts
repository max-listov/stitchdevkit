import type { StageCapture } from '../../src/engine/command.ts';
import { createPm2HostAppsOperator } from '../../src/host-apps/pm2/adapter.ts';
import { createBoundedPm2Controller } from '../../src/host-apps/pm2/control.ts';
import { readPm2HostInventory } from '../../src/host-apps/pm2/inventory.ts';
import {
  bindPm2ProcessScope,
  type Pm2ManagerScope,
} from '../../src/host-apps/pm2/scope.ts';
import type { Pm2InventoryReader } from '../../src/host-apps/pm2/scoped-inventory.ts';

/** Explicit synthetic manager authority for unit captures; native tests prove the real reader. */
export function fixturePm2Scope(): Pm2ManagerScope {
  const osUid = process.getuid?.();
  if (osUid === undefined) throw new Error('PM2 fixture requires a native UID');
  return { managerScope: '/tmp/pm2-synthetic-manager', osUid };
}
export function scopedCaptureInventory(
  capture: StageCapture,
  scope = fixturePm2Scope(),
): Pm2InventoryReader {
  return async (options = {}) => {
    const read = await readPm2HostInventory({ capture, command: 'pm2', options });
    if (read.status !== 'ok') return read;
    return {
      ...read,
      processes: read.processes.map((process) => bindPm2ProcessScope(process, scope)),
      scopes: [scope],
    };
  };
}
export function pm2OperatorFixture(
  input: Parameters<typeof createPm2HostAppsOperator>[0],
) {
  return createPm2HostAppsOperator({
    ...input,
    ...(input.capture ? { inventory: scopedCaptureInventory(input.capture) } : {}),
  });
}
export function pm2ControllerFixture(
  input: NonNullable<Parameters<typeof createBoundedPm2Controller>[0]>,
) {
  return createBoundedPm2Controller({
    ...input,
    ...(input.capture ? { inventory: scopedCaptureInventory(input.capture) } : {}),
  });
}
