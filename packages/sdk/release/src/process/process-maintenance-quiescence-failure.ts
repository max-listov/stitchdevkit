import type { ProcessStopEvidence } from './process-activation-stop.ts';

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Native uncertainty prevents a product recovery callback from overlapping a surviving predecessor. */
export class ProcessMaintenanceQuiescenceFailure extends Error {
  constructor(
    readonly recoveryAllowed: boolean,
    readonly stops: ProcessStopEvidence[],
    cause: unknown,
    readonly resourceClosures: Array<JsonValue> = [],
  ) {
    super('Maintenance predecessor quiescence could not be proven', { cause });
    this.name = 'ProcessMaintenanceQuiescenceFailure';
  }
}
