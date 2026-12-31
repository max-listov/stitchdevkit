import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { createServiceIngress } from '@stitchwire/client/server';
import { AppError, createHandler, implement } from 'stitchkit/server';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  admissionRefusal,
  ConsumerUpdateAdmissionRefusal,
  createConsumerUpdateAuthorityClient,
} from '../src/consumer-update/authority-client.ts';
import { consumerUpdateAuthorityContract } from '../src/consumer-update/authority-contract.ts';
import { CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR } from '../src/consumer-update/authority-descriptor.ts';
import {
  CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH,
  CONSUMER_UPDATE_AUTHORITY_REVISION,
  CONSUMER_UPDATE_AUTHORITY_SERVICE,
} from '../src/consumer-update/authority-policy.ts';
import { consumerUpdateIssuerRefusal } from '../src/consumer-update/authority-service.ts';
import {
  ConsumerUpdateOwnerChangedError,
  ConsumerUpdateStatusUnavailableError,
} from '../src/consumer-update/issuer.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { NodeStateLockTimeoutError } from '../src/node/state-lock.ts';
import { KernelFileLockTimeoutError } from '../src/system/kernel-file-lock.ts';
import {
  consumerOwnerAdmissionFixture,
  consumerOwnerReadHandlers,
} from './consumer-owner-fixture.ts';

const tempRoot = temporaryRoots();

/*
 * The issuer of an admission says why it refuses, and says when a retry is what clears it; a failure
 * it did not expect is written to its own log with the identity of the call, which the caller's
 * refusal names. The causes are read by their type, not by the words of a message.
 */
test('the issuer refuses with its cause, and marks the refusals a retry clears', () => {
  const logged: unknown[][] = [];
  const log = (...data: unknown[]) => logged.push(data);
  const refusal = (error: unknown) =>
    consumerUpdateIssuerRefusal(error, { id: 'request-1', traceId: 'trace-1' }, log);
  expect(
    refusal(
      new NodeStateLockTimeoutError(
        'consumer-update-issuance-x',
        new KernelFileLockTimeoutError('/locks/consumer-update-issuance-x.lock', 0),
      ),
    ),
  ).toMatchObject({ code: 'consumer-update-issuer-busy', status: 409, retryable: true });
  expect(refusal(new ConsumerUpdateOwnerChangedError('the owner moved'))).toMatchObject({
    code: 'consumer-update-owner-changed',
    status: 409,
    retryable: true,
  });
  /* A node not reached is asked again; a status read the node refused is not. */
  expect(
    refusal(new ConsumerUpdateStatusUnavailableError('offline; no lane', true)),
  ).toMatchObject({
    code: 'consumer-update-status-unavailable',
    status: 503,
    retryable: true,
  });
  expect(
    refusal(new ConsumerUpdateStatusUnavailableError('denied; not granted', false)),
  ).toMatchObject({
    code: 'consumer-update-status-refused',
    status: 502,
    retryable: false,
  });
  /* The words of a typed cause, thrown untyped, are not the cause. */
  expect(
    refusal(
      new Error('Consumer update owner changed while the issuer verified the target'),
    ),
  ).toMatchObject({ code: 'consumer-update-issuer-failed', status: 500 });
  expect(logged).toHaveLength(1);
  const unexpected = new Error('Consumer update target is not the verified suite');
  expect(refusal(unexpected)).toMatchObject({
    code: 'consumer-update-issuer-failed',
    status: 500,
    retryable: false,
    message: 'Consumer update target is not the verified suite',
  });
  expect(logged.at(-1)).toEqual([
    'consumer-update-issuer-failed (request request-1, trace trace-1):',
    unexpected,
  ]);
  const typed = new AppError('forbidden-caller', { status: 403 });
  expect(refusal(typed)).toBe(typed);
  expect(logged).toHaveLength(2);
});

/*
 * An issuer of an earlier release types no refusal: stitchkit answers its failure with an envelope
 * of its own that names no cause, which is read as the bare status it is.
 */
test('an issuer of an earlier release, which types no refusal, is read by its status', async () => {
  const fixture = await consumerOwnerAdmissionFixture(
    await tempRoot('devkit-earlier-issuer-'),
  );
  const handler = createHandler({
    services: [
      implement(consumerUpdateAuthorityContract, {
        issue: async () => {
          throw new Error('Consumer update target is not the verified suite');
        },
      }),
    ],
  });
  const door = createServiceIngress({
    descriptor: CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR,
    handler,
  });
  const issuer = createConsumerUpdateAuthorityClient({
    target: 'issuer-one',
    client: {
      invokeService: async (call) => {
        const answered = await door(
          new Request('http://ingress.invalid/v1/consumer-update-authority', {
            method: 'POST',
            body: JSON.stringify({
              v: 1,
              id: crypto.randomUUID(),
              caller: 'peer-one',
              service: CONSUMER_UPDATE_AUTHORITY_SERVICE,
              revision: CONSUMER_UPDATE_AUTHORITY_REVISION,
              operation: call.operation,
              payload: call.payload,
            }),
          }),
        );
        return {
          v: 7,
          traceId: call.traceId ?? crypto.randomUUID(),
          outcome: {
            status: 'response',
            delivery: 'received',
            httpStatus: answered.status,
            payload: await answered.text(),
          },
        };
      },
      stream: () => {
        throw new Error('the issuer answers one response');
      },
    },
  });
  const refused = await issuer.issue(fixture.request).then(
    () => null,
    (error: unknown) => error,
  );
  if (!(refused instanceof ConsumerUpdateAdmissionRefusal)) throw refused;
  expect(refused.retryable).toBe(false);
  expect(refused.message).toMatch(
    /^consumer-update-admission-refused: 500 \(the issuer named no cause; its own log has it\) \(trace [0-9a-f-]{36}\)$/,
  );
});

/** Deliver one envelope to a socket, as the node's door does. */
function post(socketPath: string, body: unknown) {
  const raw = JSON.stringify(body);
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH,
        method: 'POST',
        signal: AbortSignal.timeout(5_000),
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    request.once('error', reject);
    request.end(raw);
  });
}

/*
 * The whole way of a refusal: the controller's client, the call carried to the issuer's door, the
 * issuer's own server answering with its envelope, and the controller reading it back. The refusal
 * names the code, the cause and the trace; the door records the call in the node's audit.
 */
test('a refusal travels from the issuer to the controller with its code, cause and trace', async () => {
  const root = await tempRoot('devkit-admission-refusal-');
  const fixture = await consumerOwnerAdmissionFixture(root);
  const declaredAuditFile = path.join(root, 'declared-audit.jsonl');
  const service = await startResidentNodeReadService({
    socketPath: path.join(root, 'read.sock'),
    httpSocketPath: path.join(root, 'http.sock'),
    declaredAuditFile,
    consumerUpdateAuthority: {
      profile: async () => fixture.profile,
      issue: async () => {
        throw new ConsumerUpdateOwnerChangedError(
          'Consumer update owner changed while the issuer verified the target',
        );
      },
    },
    handlers: consumerOwnerReadHandlers(),
  });
  const socket = service.consumerUpdateAuthoritySocketPath;
  try {
    if (!socket) throw new Error('the issuer owns a socket');
    const issuer = createConsumerUpdateAuthorityClient({
      target: 'issuer-one',
      client: {
        invokeService: async (call) => {
          const answered = await post(socket, {
            v: 1,
            id: crypto.randomUUID(),
            caller: 'peer-one',
            service: CONSUMER_UPDATE_AUTHORITY_SERVICE,
            revision: CONSUMER_UPDATE_AUTHORITY_REVISION,
            operation: call.operation,
            payload: call.payload,
          });
          return {
            v: 7,
            traceId: call.traceId ?? crypto.randomUUID(),
            outcome: {
              status: 'response',
              delivery: 'received',
              httpStatus: answered.status,
              payload: answered.text,
            },
          };
        },
        stream: () => {
          throw new Error('the issuer answers one response');
        },
      },
    });
    const refused = await issuer.issue(fixture.request).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ConsumerUpdateAdmissionRefusal);
    if (!(refused instanceof ConsumerUpdateAdmissionRefusal)) throw refused;
    expect(refused.retryable).toBe(true);
    expect(refused.message).toMatch(
      /^consumer-update-admission-refused: 409 consumer-update-owner-changed: Consumer update owner changed while the issuer verified the target \(trace [0-9a-f-]{36}\)$/,
    );
    const audit = (await readFile(declaredAuditFile, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(audit).toContainEqual(
      expect.objectContaining({
        caller: 'peer-one',
        operation: 'issue',
        httpStatus: 409,
      }),
    );
  } finally {
    await service.close();
  }
});

/* A long cause is still a cause: its code and whether a retry clears it are read, its words bounded. */
test('a refusal with a long cause keeps its code, and prints a bounded part of the cause', async () => {
  const cause = 'x'.repeat(5_000);
  const refusal = await admissionRefusal(
    new Response(
      JSON.stringify({
        error: {
          code: 'consumer-update-status-unavailable',
          message: cause,
          retryable: true,
        },
      }),
      { status: 503 },
    ),
    'trace-long',
  );
  expect(refusal).toMatchObject({
    status: 503,
    code: 'consumer-update-status-unavailable',
    retryable: true,
  });
  expect(refusal.message).toBe(
    `consumer-update-admission-refused: 503 consumer-update-status-unavailable: ${'x'.repeat(4_096)}… (trace trace-long)`,
  );
});
