import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from '../../src/contract/observation.ts';
import { createInstalledDeploymentRetirementDriver } from '../../src/deployment/retirement-driver.ts';
import { HostAppsRestartObservationSchema } from '../../src/host-apps/restart-observation.ts';
import { createInstalledHostAppsOperator } from '../../src/host-apps/runtime.ts';

const input = z
  .strictObject({
    profileFile: z.string().startsWith('/'),
    targetRoot: z.string().startsWith('/'),
    action: z.enum(['snapshot', 'logs', 'restart', 'retire']),
    target: z.string().optional(),
    cursor: z.string().optional(),
    observed: HostAppsRestartObservationSchema.optional(),
    identity: ReleaseObservationIdentitySchema.optional(),
  })
  .parse(JSON.parse(Bun.argv[2] ?? 'null'));
const operator = await createInstalledHostAppsOperator(input);
if (input.action === 'snapshot')
  console.log(JSON.stringify(await operator.snapshot({ timeoutMs: 2000 })));
else if (input.action === 'retire') {
  if (!input.identity) throw new Error('Retirement identity required');
  const driver = await createInstalledDeploymentRetirementDriver({
    profileFile: input.profileFile,
  });
  await driver.stopProcesses(input.identity);
  console.log(JSON.stringify({ status: 'stopped' }));
} else {
  if (!input.target) throw new Error('Target required');
  console.log(
    JSON.stringify(
      input.action === 'logs'
        ? await operator.logSlice(input.target, 100, input.cursor, { timeoutMs: 2000 })
        : await operator.restart(input.target, input.observed, { timeoutMs: 10000 }),
    ),
  );
}
