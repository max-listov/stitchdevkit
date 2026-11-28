import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { until, untilRead } from '../../../../test/fixtures/until.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { ConsumerInstallDeclarationSchema } from '../../src/consumer-update/install.ts';
import {
  deliverConsumerUpdateAdmission,
  requestConsumerUpdateCancellation,
} from '../../src/consumer-update/owner-admission.ts';
import { createConsumerUpdateLaunch } from '../../src/consumer-update/owner-launch.ts';
import { readConsumerUpdateOwnerStatus } from '../../src/consumer-update/owner-proof.ts';
import { readConsumerUpdateLease } from '../../src/consumer-update/owner-state.ts';
import { signConsumerUpdateAuthority } from '../../src/consumer-update/update-authority.ts';

const root = Bun.argv[3];
if (!root) throw new Error('Native owner fixture root missing');
const fixtureRoot = path.dirname(root);
const FixtureSchema = z.object({
  consumerRoot: z.string(),
  install: ConsumerInstallDeclarationSchema.optional(),
  privateKeyPem: z.string(),
  version: z.string().optional(),
  context: z.object({
    stateRoot: z.string(),
    controllerBin: z.string(),
    profileInput: z.object({ targetRoot: z.string() }),
    heartbeatIntervalMs: z.number(),
  }),
});
const input = FixtureSchema.parse(
  JSON.parse(await readFile(path.join(fixtureRoot, 'fixture.json'), 'utf8')),
);
const launched = await createConsumerUpdateLaunch(
  {
    root,
    issuerNode: 'test-issuer',
    nodeId: 'test-node',
    ...(input.install ? { install: input.install } : {}),
    ...(input.version ? { version: input.version } : {}),
  },
  input.context,
);
const child = spawnUnderTest(launched.argv, {
  cwd: root,
  stdin: 'ignore',
  stdout: 'pipe',
  stderr: 'pipe',
});
const stdout = streamText(child.stdout);
const stderr = streamText(child.stderr);
let cancelled = false;
const cancel = () => {
  cancelled = true;
};
process.on('SIGTERM', cancel);
try {
  const lease = await untilRead(
    () => readConsumerUpdateLease(launched.intent.launchId, input.context),
    (found) => Boolean(found) || cancelled || child.exitCode !== null,
    60_000,
    'the worker published its lease',
  );
  if (!lease) {
    await requestConsumerUpdateCancellation(launched.intent.launchId, input.context);
    await child.exited;
    throw new Error(`Worker never published lease: ${await stderr}`);
  }
  await writeFile(
    path.join(fixtureRoot, 'ready.json'),
    JSON.stringify({
      launchId: launched.intent.launchId,
      lease,
      staging: launched.staging,
    }),
  );
  let control: unknown = null;
  await until(
    async () => {
      control = await Bun.file(path.join(fixtureRoot, 'control.json'))
        .json()
        .catch(() => null);
      return Boolean(control) || cancelled;
    },
    60_000,
    'Native fixture control timed out',
  );
  const mode = cancelled
    ? 'cancel'
    : z
        .object({
          mode: z.enum(['admit', 'expired', 'wrong-nonce', 'cancel', 'observe']),
        })
        .parse(control).mode;
  if (mode === 'cancel')
    await requestConsumerUpdateCancellation(launched.intent.launchId, input.context);
  else {
    try {
      const status = await readConsumerUpdateOwnerStatus(input.context);
      const proof = status.proofs.find(
        (candidate) => candidate.lease.leaseId === lease.leaseId,
      );
      if (!proof) {
        /*
         * A worker can refuse during observation. The terminal lease and its stderr retain the
         * cause even when the observer saw the process disappear before it finished reading.
         */
        const current = await readConsumerUpdateLease(
          launched.intent.launchId,
          input.context,
        );
        if (current?.phase === 'refused') {
          await child.exited;
          const workerRefusal = (await stderr).trim().slice(-1024);
          throw new Error(
            workerRefusal || status.refusals[0]?.reason || 'Native worker refused itself',
          );
        }
        throw new Error(status.refusals[0]?.reason ?? 'Native owner proof missing');
      }
      const now = Date.now();
      const receipt = signConsumerUpdateAuthority(
        {
          schema: 'consumer-update-authority/v2',
          consumerRoot: root,
          updaterDigest: launched.intent.updaterDigest,
          protocol: 'owner-file/v1',
          issuedAt: new Date(mode === 'expired' ? now - 20_000 : now).toISOString(),
          expiresAt: new Date(
            mode === 'expired' ? now - 1000 : now + 60_000,
          ).toISOString(),
          quiescenceEvidenceRef: `sha256:${canonicalDigest(proof)}`,
        },
        input.privateKeyPem,
      );
      if (mode === 'observe') {
        await writeFile(
          path.join(fixtureRoot, 'observation.json'),
          JSON.stringify(status),
        );
        await requestConsumerUpdateCancellation(launched.intent.launchId, input.context);
      } else {
        await deliverConsumerUpdateAdmission(
          {
            leaseId: lease.leaseId,
            generation: lease.generation,
            nonce: mode === 'wrong-nonce' ? crypto.randomUUID() : lease.nonce,
            receipt,
            exactProof: proof,
          },
          input.context,
        );
        // What a replaying holder of a delivered admission would have captured.
        await writeFile(
          path.join(fixtureRoot, 'delivered.json'),
          JSON.stringify({ receipt, exactProof: proof }),
        );
      }
    } catch (error) {
      await writeFile(
        path.join(fixtureRoot, 'refusal.json'),
        JSON.stringify({
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
      await requestConsumerUpdateCancellation(launched.intent.launchId, input.context);
    }
  }
  const code = await child.exited;
  const terminal = await readConsumerUpdateLease(launched.intent.launchId, input.context);
  console.log(
    JSON.stringify({
      code,
      stdout: await stdout,
      stderr: await stderr,
      terminalPhase: terminal?.phase,
    }),
  );
} finally {
  try {
    await requestConsumerUpdateCancellation(launched.intent.launchId, input.context);
  } finally {
    try {
      await child.exited;
    } finally {
      await stopProcessGroup(child);
      try {
        await launched.release();
        /* Observed here, before process exit would remove a scratch the release left behind. */
        await writeFile(
          path.join(fixtureRoot, 'released.json'),
          JSON.stringify({
            stagingExists: await stat(launched.staging).then(
              () => true,
              () => false,
            ),
          }),
        );
      } finally {
        process.off('SIGTERM', cancel);
      }
    }
  }
}
