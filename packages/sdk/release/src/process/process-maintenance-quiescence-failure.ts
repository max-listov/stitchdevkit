import type {
  Pm2PredecessorResources,
  Pm2ResourceClosure,
} from '../adapters/pm2-resource-contract.ts';
import type { ProcessStopEvidence } from './process-activation-stop.ts';

/** Native uncertainty prevents a product recovery callback from overlapping a surviving predecessor. */
export class ProcessMaintenanceQuiescenceFailure extends Error {
  constructor(
    readonly recoveryAllowed: boolean,
    readonly stops: ProcessStopEvidence[],
    cause: unknown,
    readonly resourceClosures: Array<{
      name: string;
      resources: Pm2PredecessorResources;
      released: Pm2ResourceClosure;
    }> = [],
  ) {
    super('Maintenance predecessor quiescence could not be proven', { cause });
    this.name = 'ProcessMaintenanceQuiescenceFailure';
  }
}
