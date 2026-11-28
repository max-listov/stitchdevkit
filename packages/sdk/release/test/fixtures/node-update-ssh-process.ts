import { z } from 'zod';
import {
  NodeUpdateAbsolutePathSchema,
  NodeUpdateSourceSchema,
} from '../../src/node/update/contract.ts';
import { copyRemoteNodeUpdateSource } from '../../src/node/update/source-ssh.ts';

const requestFile = process.argv[2];
if (!requestFile) throw new Error('fixture-request-missing');
const request = z
  .strictObject({
    source: NodeUpdateSourceSchema,
    destination: NodeUpdateAbsolutePathSchema,
    publicKeyPem: z.string(),
  })
  .parse(await Bun.file(requestFile).json());
try {
  const { source } = request;
  if (source.kind !== 'ssh') throw new Error('fixture-ssh-source-required');
  const result = await copyRemoteNodeUpdateSource({ ...request, source });
  process.stdout.write(
    JSON.stringify({ version: result.head.manifest.version, bytes: result.bytes }),
  );
} catch (error) {
  process.stderr.write(
    error instanceof Error ? error.message : 'fixture-unexpected-failure',
  );
  process.exitCode = 1;
}
