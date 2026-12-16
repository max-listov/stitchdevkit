import { releaseProcessContextFor } from '../release-process-context.ts';
import type { ReleaseRunContext } from './context.ts';

/**
 * Whether this zero-downtime release restarts its processes once instead of moving them, asked of
 * the supervisor once and before availability is measured, so the measurement, the activation
 * intent and the result all name the strategy the release actually runs with.
 *
 * A node whose switch answers while its front proxy still sends routes straight to their processes
 * cannot take a move through the switch: a restart is what puts those routes behind it, or registers
 * the services a project's vhost is then pointed at. The project's declaration is not edited for
 * that one release; the reason is printed with the step that follows, and the next release moves.
 */
export async function settleSwitchBootstrap(context: ReleaseRunContext): Promise<void> {
  if (context.switchBootstrap !== undefined) return;
  context.switchBootstrap = null;
  if (context.availability.targetBindingStrategy !== 'zero-downtime') return;
  const { options } = context;
  const ask = options.project.processSupervisor.routesBypassSwitch;
  if (options.processMode === 'filesystem' || ask === undefined) return;
  const reason = await ask.call(
    options.project.processSupervisor,
    releaseProcessContextFor(options, context.activationAttempt),
  );
  if (reason === null) return;
  context.switchBootstrap = reason;
  context.availability = {
    status: 'not-measured',
    targetBindingStrategy: 'disruptive',
    interruptionMs: null,
  };
  console.warn(`⚠ zero-downtime release restarts once: ${reason}`);
}
