import { createWireClient, type WireClient } from '@stitchwire/client';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  ConsumerUpdateAdmissionRequestSchema,
  type ConsumerUpdateAdmissionResponse,
  ConsumerUpdateAdmissionResponseSchema,
} from '../../../src/consumer-update/owner-contract.ts';
import { signConsumerUpdateAuthority } from '../../../src/consumer-update/update-authority.ts';
import { createFittingWireClient } from '../node/service/wire-client-socket.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { readNodeUpdateStatus } from '../node/update/status.ts';
import { assertMayCallAnotherNode, type readNodeZone } from '../node/zone.ts';
import {
  type ConsumerUpdateIssuerProfile,
  ConsumerUpdateIssuerProfileSchema,
} from './issuer-contract.ts';
import {
  consumerUpdateIssuanceName,
  prepareConsumerUpdateIssuerState,
  readConsumerUpdateIssuance,
  writeConsumerUpdateIssuance,
} from './issuer-state.ts';
import {
  assertConsumerUpdateCachedAdmission,
  consumerUpdateProofFromStatus,
  readConsumerUpdateIssuerKeys,
  verifyConsumerUpdateIssuerTarget,
} from './issuer-verification.ts';

type IssuerWireClient = Pick<WireClient, 'call'> & {
  status: (
    options?: Parameters<WireClient['status']>[0],
  ) => Promise<Pick<Awaited<ReturnType<WireClient['status']>>, 'nodeId'>>;
};

/** The owner's lease or mutator moved between the two reads that bracket the verification of the target. */
export class ConsumerUpdateOwnerChangedError extends Error {
  override name = 'ConsumerUpdateOwnerChangedError';
}

/**
 * The consumer's fixed status could not be read, so there is no lease to issue against yet.
 * `retryable` when the node was not reached or had no room, which a later ask may find otherwise.
 */
export class ConsumerUpdateStatusUnavailableError extends Error {
  override name = 'ConsumerUpdateStatusUnavailableError';
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

type WireCallResult = Awaited<ReturnType<WireClient['call']>>;

/**
 * Whether a later ask may find the status read otherwise: the node was not reached (offline, a
 * timeout, a lost transport) or had no room for the call. Wire answers a call it did not deliver
 * with a non-zero code, so the code says nothing here; a read the node refused, or ran and
 * failed, is the node's answer and is not asked again.
 */
function statusReadMayClear(
  result: Pick<WireCallResult, 'failure' | 'refusal'>,
): boolean {
  return (
    result.failure === 'offline' ||
    result.failure === 'timeout' ||
    result.failure === 'transport' ||
    result.refusal === 'capacity'
  );
}

function statusReadCause(
  result: Pick<WireCallResult, 'code' | 'failure' | 'refusal' | 'truncated'>,
): string {
  if (result.refusal !== 'none') return `refusal ${result.refusal}`;
  if (result.failure !== 'none') return result.failure;
  return result.truncated ? 'output truncated' : `exit ${result.code}`;
}

/** Trusted internal readers can be replaced; authenticated ingress never supplies them. */
export interface ConsumerUpdateIssuerInput {
  caller: string;
  request: unknown;
  profile: ConsumerUpdateIssuerProfile;
  signal?: AbortSignal;
  client?: IssuerWireClient;
  readLocalStatus?: (input: { signal?: AbortSignal }) => Promise<unknown>;
  readIssuance?: typeof readConsumerUpdateIssuance;
  verifyTarget?: typeof verifyConsumerUpdateIssuerTarget;
  /** The machine's zone, read before the issuer reads a caller on another node. */
  readZone?: typeof readNodeZone;
}

/** Measures native owner state locally or through a fixed peer read; requests only name leases. */
export async function issueConsumerUpdateAdmission(
  input: ConsumerUpdateIssuerInput,
): Promise<ConsumerUpdateAdmissionResponse> {
  const profile = ConsumerUpdateIssuerProfileSchema.parse(input.profile);
  const request = ConsumerUpdateAdmissionRequestSchema.parse(input.request);
  if (!profile.callers.includes(input.caller))
    throw new Error('Consumer update issuer caller is not admitted');
  input.signal?.throwIfAborted();
  await prepareConsumerUpdateIssuerState(profile.stateRoot);
  const owned = input.client
    ? null
    : await createFittingWireClient(
        {
          socketPath: profile.wireSocketPath,
          timeoutMs: 120_000,
          maxResponseBytes: 262_144,
        },
        'consumer-update-issuer-wire',
        createWireClient,
      );
  const client = input.client ?? owned;
  if (!client) throw new Error('Consumer update issuer transport is unavailable');
  const readProof = async () => {
    input.signal?.throwIfAborted();
    const options = { ...(input.signal ? { signal: input.signal } : {}) };
    const identity = await client.status(options);
    input.signal?.throwIfAborted();
    if (identity.nodeId === input.caller) {
      const status = await (input.readLocalStatus ?? readNodeUpdateStatus)(options);
      input.signal?.throwIfAborted();
      return consumerUpdateProofFromStatus(input.caller, request, status);
    }
    await assertMayCallAnotherNode({
      operation: 'consumer-update-issuer',
      ...(input.readZone ? { readZone: input.readZone } : {}),
    });
    const result = await client.call(
      { to: input.caller, argv: ['devkit-status'], timeoutMs: 30_000 },
      options,
    );
    input.signal?.throwIfAborted();
    if (
      result.code !== 0 ||
      result.failure !== 'none' ||
      result.refusal !== 'none' ||
      result.truncated
    )
      throw new ConsumerUpdateStatusUnavailableError(
        `Consumer update fixed status read failed: ${statusReadCause(result)}; ${result.detail}`,
        statusReadMayClear(result),
      );
    return consumerUpdateProofFromStatus(
      input.caller,
      request,
      JSON.parse(result.stdout),
    );
  };
  try {
    return await withNodeStateLock(
      {
        stateRoot: profile.stateRoot,
        name: consumerUpdateIssuanceName(input.caller, request),
        waitMs: 10_000,
        ...(input.signal ? { signal: input.signal } : {}),
      },
      async () => {
        const before = await readProof();
        const keys = await readConsumerUpdateIssuerKeys(profile, before);
        const name = consumerUpdateIssuanceName(input.caller, request);
        const cached = await (input.readIssuance ?? readConsumerUpdateIssuance)(
          profile.stateRoot,
          name,
        );
        if (cached) {
          if (
            cached.caller !== input.caller ||
            canonicalDigest(cached.request) !== canonicalDigest(request)
          )
            throw new Error('Consumer update cached issuance identity refused');
          assertConsumerUpdateCachedAdmission(cached.response, before, keys.publicKeyPem);
          input.signal?.throwIfAborted();
          return cached.response;
        }
        await (input.verifyTarget ?? verifyConsumerUpdateIssuerTarget)(
          profile,
          before,
          keys.publicKeyPem,
        );
        const exactProof = await readProof();
        if (
          canonicalDigest(before.lease) !== canonicalDigest(exactProof.lease) ||
          before.supportedMutatorRevision !== exactProof.supportedMutatorRevision
        )
          throw new ConsumerUpdateOwnerChangedError(
            'Consumer update owner changed while the issuer verified the target',
          );
        input.signal?.throwIfAborted();
        const now = Date.now();
        const receipt = signConsumerUpdateAuthority(
          {
            schema: 'consumer-update-authority/v2',
            consumerRoot: exactProof.lease.launch.consumerRoot,
            updaterDigest: exactProof.lease.launch.updaterDigest,
            protocol: 'owner-file/v1',
            issuedAt: new Date(now).toISOString(),
            expiresAt: new Date(
              Math.min(now + 5 * 60_000, Date.parse(exactProof.lease.launch.expiresAt)),
            ).toISOString(),
            quiescenceEvidenceRef: `sha256:${canonicalDigest(exactProof)}`,
          },
          keys.privateKeyPem,
        );
        const response = ConsumerUpdateAdmissionResponseSchema.parse({
          receipt,
          exactProof,
        });
        await writeConsumerUpdateIssuance(profile.stateRoot, name, {
          schema: 'consumer-update-issued/v1',
          caller: input.caller,
          request,
          response,
        });
        return response;
      },
    );
  } finally {
    owned?.close();
  }
}
