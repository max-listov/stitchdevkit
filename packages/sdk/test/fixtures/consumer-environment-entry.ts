import { readFile } from 'node:fs/promises';
import { inspectConsumerGateProof, verifySelf } from 'stitchdevkit';

const [root, keyFile, attestationPath] = Bun.argv.slice(2);
if (!root || !keyFile || !attestationPath)
  throw new Error('consumer-environment-entry needs root, public key and attestation');
try {
  const input = { root, publicKeyPem: await readFile(keyFile, 'utf8') };
  const verified = await verifySelf(input);
  const proof = await inspectConsumerGateProof(input);
  console.log(
    JSON.stringify({
      gates: verified.gates,
      status: proof.status,
      tool: proof.toolIdentity,
    }),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
