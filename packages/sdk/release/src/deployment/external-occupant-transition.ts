import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { probeLocalPort } from '../node/local-port-ownership.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import {
  DeploymentReservationRegistrySchema,
  DeploymentReservationSchema,
  ExternalOccupantTransitionReceiptSchema,
  type ExternalOccupantTransitionRequest,
  ExternalOccupantTransitionRequestSchema,
} from './reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from './reservation-registry.ts';

export const ExternalOccupantTransitionOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('completed'),
    receipt: ExternalOccupantTransitionReceiptSchema,
    changed: z.boolean(),
  }),
  z.strictObject({
    status: z.literal('refused'),
    reason: z.enum([
      'request-conflict',
      'occupant-changed',
      'permanent-occupant',
      'port-still-listening',
      'port-not-measured',
      'port-ownership-conflict',
      'reservation-changed',
    ]),
    detail: z.string(),
  }),
]);
export type ExternalOccupantTransitionOutcome = z.infer<
  typeof ExternalOccupantTransitionOutcomeSchema
>;

/** Explicit owner cutover. Ordinary import never consumes an external occupant. */
export async function transitionExternalOccupant(input: {
  stateRoot: string;
  request: ExternalOccupantTransitionRequest;
  /** The caller says that the service of a `permanent` record is gone for good. */
  permanent?: boolean;
  probe?: (port: number) => Promise<'free' | 'occupied'>;
  now?: () => Date;
}): Promise<ExternalOccupantTransitionOutcome> {
  const request = ExternalOccupantTransitionRequestSchema.parse(input.request);
  const refuse = (
    reason: Extract<ExternalOccupantTransitionOutcome, { status: 'refused' }>['reason'],
    detail: string,
  ): ExternalOccupantTransitionOutcome => ({ status: 'refused', reason, detail });
  return withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'deployment-reservations' },
    async () => {
      const registry = await readDeploymentReservations(input.stateRoot);
      const previous = registry.occupantTransitions.find(
        (one) => one.request.requestId === request.requestId,
      );
      if (previous) {
        if (canonicalJson(previous.request) !== canonicalJson(request))
          return refuse(
            'request-conflict',
            'The request ID already names a different ownership transition',
          );
        const current = registry.reservations.find(
          (one) => one.port === request.expected.port,
        );
        const replacement = registry.occupants.find(
          (one) => one.port === request.expected.port,
        );
        if (
          replacement ||
          canonicalJson(current ?? null) !== canonicalJson(previous.reservation)
        )
          return refuse(
            'reservation-changed',
            'The completed transition no longer describes the current owner; no replacement was changed',
          );
        return { status: 'completed', receipt: previous, changed: false };
      }
      const occupant = registry.occupants.find(
        (one) => one.port === request.expected.port,
      );
      if (canonicalJson(occupant ?? null) !== canonicalJson(request.expected))
        return refuse(
          'occupant-changed',
          'The port does not have the exact expected external occupant',
        );
      if (request.expected.permanence === 'permanent') {
        if (request.action.kind === 'transfer')
          return refuse(
            'permanent-occupant',
            'The port of a permanent service is not transferred to a deployment',
          );
        if (input.permanent !== true)
          return refuse(
            'permanent-occupant',
            'The record is permanent: a stopped service keeps its port. If the service is gone for good, repeat the command with --permanent',
          );
      }
      if (
        registry.reservations.some((one) => one.port === request.expected.port) ||
        registry.runtimeLeases.some((one) => one.port === request.expected.port)
      )
        return refuse('port-ownership-conflict', 'Another issued owner holds the port');
      const completedAt = (input.now ?? (() => new Date()))().toISOString();
      let reservation: z.infer<typeof DeploymentReservationSchema> | null = null;
      const action = request.action;
      if (action.kind === 'retire') {
        let listening: 'free' | 'occupied';
        try {
          listening = await (input.probe ?? probeLocalPort)(request.expected.port);
        } catch (error) {
          return refuse(
            'port-not-measured',
            `Whether anything listens on the port could not be read, so the record stays: ${describeFailure(error)}`,
          );
        }
        if (listening !== 'free')
          return refuse(
            'port-still-listening',
            'Stop the known listener before retirement, or explicitly transfer its ownership',
          );
      } else {
        if (
          registry.reservations.some(
            (one) =>
              canonicalJson(one.identity) === canonicalJson(action.identity) &&
              one.variable === action.variable,
          )
        )
          return refuse(
            'port-ownership-conflict',
            'The new deployment already has this variable assigned',
          );
        reservation = DeploymentReservationSchema.parse({
          identity: action.identity,
          variable: action.variable,
          port: request.expected.port,
          assignedAt: completedAt,
          probe: { outcome: 'not-probed', observedAt: completedAt },
        });
      }
      const receipt = ExternalOccupantTransitionReceiptSchema.parse({
        schema: 'external-occupant-transition/v1',
        request,
        completedAt,
        reservation,
      });
      await writeDeploymentReservationRegistryUnderLock(
        input.stateRoot,
        DeploymentReservationRegistrySchema.parse({
          ...registry,
          revision: registry.revision + 1,
          occupants: registry.occupants.filter(
            (one) => one.port !== request.expected.port,
          ),
          reservations: reservation
            ? [...registry.reservations, reservation].sort((a, b) => a.port - b.port)
            : registry.reservations,
          quarantined: reservation
            ? registry.quarantined
            : [
                ...registry.quarantined,
                { port: request.expected.port, releasedAt: completedAt },
              ].sort((a, b) => a.port - b.port),
          occupantTransitions: [...registry.occupantTransitions, receipt],
        }),
      );
      return { status: 'completed', receipt, changed: true };
    },
  );
}
