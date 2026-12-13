import type { WireClient } from '@stitchwire/client';
import type { z } from 'zod';
import type { AppsControlCallSchema } from '../../apps-control/contract.ts';
import { runtimeOwnerContract } from '../owner/owner-contract.ts';
import { ownerCatalogCalls } from './owner-wire-catalog.ts';
import { ownerJobCalls } from './owner-wire-jobs.ts';
import { ownerLogCalls } from './owner-wire-logs.ts';
import { ownerOperationCalls } from './owner-wire-operations.ts';
import { createOwnerTransport } from './owner-wire-transport.ts';

/** One generated-descriptor client for CLI, UI and agent callers. */
export function createRuntimeOwnerWireClient(input: {
  client: Pick<WireClient, 'invokeService' | 'stream'>;
  target: string;
}) {
  const transport = createOwnerTransport(input);
  return {
    ...ownerCatalogCalls(transport),
    ...ownerOperationCalls(transport),
    ...ownerLogCalls(transport),
    ...ownerJobCalls(transport),
    devStandPinGrants: (requestId = crypto.randomUUID()) =>
      transport.callWithOutput(
        'dev-stand-pin-grants',
        { requestId },
        runtimeOwnerContract.endpoints['dev-stand-pin-grants'].output,
      ),
    pinDevStand: (
      standId: string,
      until: string,
      reason: string,
      requestId = crypto.randomUUID(),
    ) =>
      transport.callWithOutput(
        'dev-stand-pin',
        { requestId, standId, until, reason },
        runtimeOwnerContract.endpoints['dev-stand-pin'].output,
      ),
    unpinDevStand: (standId: string, requestId = crypto.randomUUID()) =>
      transport.callWithOutput(
        'dev-stand-unpin',
        { requestId, standId },
        runtimeOwnerContract.endpoints['dev-stand-unpin'].output,
      ),
    /** Start, stop, restart or remove dev stands and quick runs by DevKit's methods (`app-control`). */
    controlApps: (request: z.input<typeof AppsControlCallSchema>) =>
      transport.callWithOutput(
        'app-control',
        request,
        runtimeOwnerContract.endpoints['app-control'].output,
      ),
    call: transport.call,
  };
}
