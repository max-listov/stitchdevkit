import type { RuntimeDefinition } from '../../contract/runtime-owner.ts';
import { createRuntimePlan } from '../target/plan.ts';
import type { RuntimeOwnerInput } from './owner-input.ts';

/** Builds the plan of a definition from what the node observes of it. */
export function createRuntimePlanner(
  input: Pick<
    RuntimeOwnerInput,
    'capabilities' | 'observe' | 'observeRemote' | 'probePort'
  >,
) {
  /*
   * Every fixed port this definition declares, asked once each.
   *
   * Only the ports of actions that are meant to be running: a stopped target's
   * declared port is nobody's conflict, and probing it would spend a read to learn
   * something the plan does not use. The set is deduplicated because two actions
   * legitimately name one port in a definition where only one of them runs.
   */
  async function portHolders(
    definition: RuntimeDefinition,
  ): Promise<ReadonlyMap<number, 'free' | 'occupied'> | undefined> {
    const probe = input.probePort;
    if (probe === undefined) return undefined;
    const ports = new Set(
      definition.actions
        .filter((action) => action.desired === 'running' && action.port.kind === 'fixed')
        .map((action) => (action.port.kind === 'fixed' ? action.port.port : 0)),
    );
    const held = new Map<number, 'free' | 'occupied'>();
    for (const port of ports) held.set(port, await probe(port));
    return held;
  }
  return async function plan(
    definition: RuntimeDefinition,
    intent?: 'reconcile' | 'restart',
  ) {
    const held = await portHolders(definition);
    return createRuntimePlan({
      definition,
      capabilities: input.capabilities,
      observed: await input.observe?.(definition),
      remoteObserved: await input.observeRemote?.(definition),
      ...(held === undefined ? {} : { portHolders: held }),
      ...(intent ? { intent } : {}),
    });
  };
}

export type RuntimePlanner = ReturnType<typeof createRuntimePlanner>;
