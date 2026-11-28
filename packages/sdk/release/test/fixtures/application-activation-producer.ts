import { z } from 'zod';
import { canonicalJson } from '../../../src/index.ts';
import {
  type ApplicationActivationContext,
  ApplicationActivationContextSchema,
  MAX_ACTIVATION_CONTEXT_BYTES,
} from '../../src/managed-application/application-activation-context.ts';
import {
  type ApplicationLifecycleBoundary,
  ApplicationLifecycleBoundarySchema,
} from '../../src/managed-application/application-stop-ready-contract.ts';

/*
 * What an application does with the context the engine gives it: read its own entry from the
 * environment, arm it, and capture the lifecycle boundary at the real moment. The engine ships the
 * contract and consumes the evidence; the producer lives in the application, so the reference of it
 * the engine's tests run against is here and not in the package.
 */

export function readApplicationActivationContext(
  raw: string | undefined,
  processName: string,
): ApplicationActivationContext | null {
  if (raw === undefined) return null;
  if (Buffer.byteLength(raw) > MAX_ACTIVATION_CONTEXT_BYTES)
    throw new Error('application-activation-context-oversized');
  const contexts = z
    .record(z.string(), ApplicationActivationContextSchema)
    .parse(JSON.parse(raw));
  const context = contexts[processName] ?? null;
  if (context && (context.processName !== processName || context.kind !== 'ready'))
    throw new Error('application-activation-context-process-mismatch');
  return context;
}

/** Call capture at the application's real lifecycle boundary, never after the release. */
export function createApplicationLifecycleCapture(input: {
  processName: string;
  producerId: string;
  releaseSha: string;
  epoch: () => ApplicationLifecycleBoundary['epoch'];
  clock: () => ApplicationLifecycleBoundary['clock'];
}) {
  let armed: ApplicationActivationContext | null = null;
  return {
    arm(raw: ApplicationActivationContext): void {
      const context = ApplicationActivationContextSchema.parse(raw);
      if (
        context.processName !== input.processName ||
        context.releaseSha !== input.releaseSha ||
        !context.activation.invocationId
      )
        throw new Error('application-activation-context-unavailable');
      if (
        armed &&
        (armed.activation.activationId !== context.activation.activationId ||
          canonicalJson(armed) !== canonicalJson(context))
      )
        throw new Error('application-activation-context-conflict');
      const epoch = input.epoch();
      if (
        context.expectedEpoch &&
        (context.expectedEpoch.pid !== epoch.pid ||
          canonicalJson(context.expectedEpoch.startTime) !==
            canonicalJson(epoch.startTime))
      )
        throw new Error('application-activation-context-epoch-mismatch');
      armed = context;
    },
    capture(): ApplicationLifecycleBoundary {
      const context = armed;
      if (!context) throw new Error('application-activation-context-not-armed');
      if (context.activation.purpose === 'recovery')
        throw new Error('application-recovery-requires-independent-evidence');
      const epoch = input.epoch();
      if (
        context.expectedEpoch &&
        (context.expectedEpoch.pid !== epoch.pid ||
          canonicalJson(context.expectedEpoch.startTime) !==
            canonicalJson(epoch.startTime))
      )
        throw new Error('application-activation-context-epoch-mismatch');
      const { activation, expectedEpoch: _expectedEpoch, ...identity } = context;
      const boundary = ApplicationLifecycleBoundarySchema.parse({
        ...identity,
        schema: 'application-lifecycle-boundary/v1',
        invocationId: activation.invocationId,
        attemptId: activation.attemptId,
        epoch,
        clock: input.clock(),
        occurredAt: new Date().toISOString(),
        source: { kind: 'application-attestation', producerId: input.producerId },
      });
      armed = null;
      return boundary;
    },
  };
}
