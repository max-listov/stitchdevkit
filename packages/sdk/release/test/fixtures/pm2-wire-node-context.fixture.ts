import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { nodeTargetRoot } from '../../../src/node-target-root.ts';
import { HostAppsProfileSchema } from '../../src/host-apps/profile.ts';
import { createGenerationWireServiceDriver } from '../../src/node/service/generation-driver.ts';
import { withWireServiceLock } from '../../src/node/service/wire-service-fence.ts';
import { resolveGenerationWireServices } from '../../src/node/service/wire-service-generation.ts';
import { ReleaseProcessBindingSchema } from '../../src/process/process-binding.ts';
import { fakeWireAgent } from './wire-agent-fake.ts';

const file = z.string().min(1).parse(Bun.argv[2]);
const configuration = z
  .strictObject({
    profileFile: z.string(),
    stateRoot: z.string(),
    binding: ReleaseProcessBindingSchema,
  })
  .parse(JSON.parse(await readFile(file, 'utf8')));
const generation = configuration.binding.runtimeGeneration;
if (!generation) throw new Error('Fixture generation missing');
const [binding] = await resolveGenerationWireServices(
  generation,
  configuration.binding,
  configuration.stateRoot,
);
if (!binding) throw new Error('Fixture service missing');
const driver = createGenerationWireServiceDriver(
  { nodeProfileFile: configuration.profileFile },
  {
    agent: fakeWireAgent({
      configFile: path.join(nodeTargetRoot(), 'etc/wire.json'),
    }),
    loadWaitMs: 0,
    agentPollMs: 0,
  },
);
const checked = await driver.check(binding, [binding.fence]);
if (checked.status !== 'would-publish')
  throw new Error(`Fixture check ${checked.status}`);
const published = await driver.publish(binding, [binding.fence]);
if (published.status !== 'published')
  throw new Error(`Fixture publish ${published.status}`);
await driver.assertPublished(binding);
let health: Promise<void> | undefined;
await withWireServiceLock(
  HostAppsProfileSchema.parse(
    JSON.parse(await readFile(configuration.profileFile, 'utf8')),
  ).stateRoot,
  binding.service.id,
  async () => {
    let settled = false;
    health = driver.assertPublished(binding).finally(() => {
      settled = true;
    });
    // sleeps: a bounded interval in which health must not finish while another operation holds the service lock.
    await Bun.sleep(100);
    if (settled) {
      await health;
      throw new Error('wire-health-escaped-service-lock');
    }
  },
);
await health;
const withdrawn = await driver.withdraw(binding);
if (withdrawn.status !== 'withdrawn')
  throw new Error(`Fixture withdrawal ${withdrawn.status}`);
console.log('SCOPED_NODE_WIRE_VERIFIED');
