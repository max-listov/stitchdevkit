import { AsyncLocalStorage } from 'node:async_hooks';
import type { GateMeasurement } from './gate-measurement-contract.ts';

const collected = new AsyncLocalStorage<GateMeasurement[]>();

/**
 * Run `action` and append to `into` what every gate it ran measured, in the order they finished.
 * The caller holds the list, so a run whose gates failed still says what each of them spent.
 */
export function measuringGates<T>(
  into: GateMeasurement[],
  action: () => Promise<T>,
): Promise<T> {
  return collected.run(into, action);
}

export function recordGateMeasurement(measurement: GateMeasurement): void {
  collected.getStore()?.push(measurement);
}
