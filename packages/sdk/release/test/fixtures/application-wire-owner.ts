import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createServiceIngress, serviceCaller } from '@stitchwire/client/server';
import { createHandler, implement } from 'stitchkit/server';
import { z } from 'zod';
import {
  applicationWireContract,
  applicationWireDescriptor,
} from './application-wire-contract.ts';

const releaseRoot = z.string().min(1).parse(Bun.env.DEVKIT_RELEASE_ROOT);
const socket = z.string().min(1).parse(Bun.env.FIXTURE_WIRE_SOCKET);
const source = z
  .object({ revision: z.string() })
  .parse(
    JSON.parse(await readFile(path.join(releaseRoot, 'wire/descriptor.json'), 'utf8')),
  );
const descriptor = applicationWireDescriptor(source.revision);
let writes = 0;
const result = (req: Request | undefined) => ({
  revision: String(descriptor.revision),
  caller: serviceCaller({ req })?.caller ?? 'unknown',
  writes,
});
const handler = createHandler({
  services: [
    implement(applicationWireContract, {
      status: ({ req }) => result(req),
      mutate: ({ req }) => {
        writes += 1;
        return result(req);
      },
    }),
  ],
});
process.umask(0o077);
const server = Bun.serve({
  unix: socket,
  fetch: createServiceIngress({ descriptor, handler }),
});
process.on('SIGINT', () => {
  server.stop(true);
  process.exit(0);
});
process.on('SIGTERM', () => {
  server.stop(true);
  process.exit(0);
});
