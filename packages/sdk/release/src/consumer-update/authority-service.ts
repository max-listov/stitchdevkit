import { serviceCaller } from '@stitchwire/client/server';
import { AppError, forbidden, implement, unauthorized } from 'stitchkit/server';
import { NodeStateLockTimeoutError } from '../node/state-lock.ts';
import { consumerUpdateAuthorityContract } from './authority-contract.ts';
import {
  ConsumerUpdateOwnerChangedError,
  ConsumerUpdateStatusUnavailableError,
  issueConsumerUpdateAdmission,
} from './issuer.ts';
import type { ConsumerUpdateIssuerProfile } from './issuer-contract.ts';

export function consumerUpdateAuthorityService(input: {
  profile: () => Promise<ConsumerUpdateIssuerProfile | null>;
  issue?: typeof issueConsumerUpdateAdmission;
}) {
  return implement(consumerUpdateAuthorityContract, {
    issue: async ({ input: request, req, signal }) => {
      const delivered = serviceCaller({ req });
      const caller = delivered?.caller;
      if (!caller) unauthorized('consumer update issuer caller is unnamed');
      const profile = await input.profile();
      if (!profile?.callers.includes(caller))
        forbidden('consumer update issuer caller is not granted the issue operation');
      try {
        return await (input.issue ?? issueConsumerUpdateAdmission)({
          caller,
          request,
          profile,
          signal,
        });
      } catch (error) {
        throw consumerUpdateIssuerRefusal(error, delivered ?? null);
      }
    },
  });
}

/**
 * The refusal the caller reads, with its cause. The caller is a node of the same owner, admitted
 * by name, so it is told the cause; the causes a retry clears — another admission of the same
 * consumer holding the issuer's state, an owner that changed while the target was verified, a
 * status that could not be read yet — say they are worth retrying. A failure of any other kind is
 * written to the issuer's own log with its stack and the call's identity, which the caller's
 * refusal names, so the two are read together.
 */
export function consumerUpdateIssuerRefusal(
  error: unknown,
  call: { id: string; traceId: string } | null,
  log: (...data: unknown[]) => void = console.error,
): unknown {
  if (AppError.is(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof NodeStateLockTimeoutError)
    return new AppError('consumer-update-issuer-busy', {
      status: 409,
      retryable: true,
      message: `another admission of this consumer holds the issuer's state: ${message}`,
      cause: error,
    });
  if (error instanceof ConsumerUpdateOwnerChangedError)
    return new AppError('consumer-update-owner-changed', {
      status: 409,
      retryable: true,
      message,
      cause: error,
    });
  if (error instanceof ConsumerUpdateStatusUnavailableError)
    return new AppError(
      error.retryable
        ? 'consumer-update-status-unavailable'
        : 'consumer-update-status-refused',
      {
        status: error.retryable ? 503 : 502,
        retryable: error.retryable,
        message,
        cause: error,
      },
    );
  log(
    `consumer-update-issuer-failed${call ? ` (request ${call.id}, trace ${call.traceId})` : ''}:`,
    error,
  );
  return new AppError('consumer-update-issuer-failed', {
    status: 500,
    retryable: false,
    message,
    cause: error,
  });
}
