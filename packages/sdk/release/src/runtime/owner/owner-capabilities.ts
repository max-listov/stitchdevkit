import type { RuntimeCapability } from '../target/plan.ts';
import {
  RUNTIME_OWNER_CONTRACT_VERSION,
  RuntimeOwnerCapabilitySchema,
} from './owner-capability.ts';

type RuntimeFeature = 'open' | 'logs' | 'restart' | 'force';

export function runtimeOwnerCapabilities(input: {
  nodeId: string;
  bootId: string;
  drivers: readonly RuntimeCapability[];
  open: boolean;
  logs: boolean;
  externalClose: boolean;
}) {
  const ids: RuntimeFeature[] = ['open', 'logs', 'restart', 'force'];
  const operations = ids.map((id) => {
    const targets = input.drivers
      .filter((driver) => {
        if (id === 'open') return input.open;
        if (id === 'logs') return input.logs;
        if (id === 'force') return driver.operations.includes('force');
        return (
          driver.operations.includes('observe') &&
          driver.operations.includes('start') &&
          driver.operations.includes('stop')
        );
      })
      .map((driver) => driver.target)
      .sort();
    return {
      id,
      status: targets.length > 0 ? 'supported' : 'unsupported',
      targets,
      reason: targets.length > 0 ? null : `${id} is unavailable on this node`,
    };
  });
  return RuntimeOwnerCapabilitySchema.parse({
    schema: 'runtime-owner-capabilities/v2',
    contractVersion: RUNTIME_OWNER_CONTRACT_VERSION,
    nodeId: input.nodeId,
    bootId: input.bootId,
    drivers: [...input.drivers],
    operations,
    externalClose: input.externalClose,
    limits: { definitions: 1_024, actions: 128, parallel: 32 },
  });
}
