import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { ConsumerUpdateOwnerProofSchema } from '../../../src/consumer-update/owner-contract.ts';
import { ConsumerUpdateIssuerProfileSchema } from '../../src/consumer-update/issuer-contract.ts';
import { verifyConsumerUpdateIssuerTarget } from '../../src/consumer-update/issuer-verification.ts';

const [hostFile, inputFile] = Bun.argv.slice(2);
if (!hostFile || !inputFile) throw new Error('fixture inputs missing');
const hostBytes = await readFile(hostFile, 'utf8');
let deniedWrite = false;
try {
  await writeFile(`${hostFile}.write`, 'unexpected');
} catch (error) {
  deniedWrite = error instanceof Error && 'code' in error && error.code === 'EROFS';
}
if (!deniedWrite) throw new Error('host temporary filesystem write was not denied');
const input = z
  .strictObject({
    profile: ConsumerUpdateIssuerProfileSchema,
    proof: ConsumerUpdateOwnerProofSchema,
    publicKeyPem: z.string(),
  })
  .parse(JSON.parse(await readFile(inputFile, 'utf8')));
await verifyConsumerUpdateIssuerTarget(input.profile, input.proof, input.publicKeyPem);
console.log(JSON.stringify({ hostBytes, deniedWrite, target: 'verified' }));
