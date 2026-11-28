import { z } from 'zod';
import { createInstalledHostAppsOperator } from '../../src/host-apps/runtime.ts';

const input = z
  .strictObject({
    profileFile: z.string().startsWith('/'),
    targetRoot: z.string().startsWith('/'),
  })
  .parse(JSON.parse(Bun.argv[2] ?? 'null'));
const operator = await createInstalledHostAppsOperator(input);
console.log(JSON.stringify(await operator.snapshot({ timeoutMs: 2_000 })));
