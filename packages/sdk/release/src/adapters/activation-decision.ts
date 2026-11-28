import type { ReleaseProcessDecision } from '../process/process-binding.ts';

export function selectActivationDecision(input: {
  sameRelease: boolean;
  previouslyVerified: boolean;
  registered: boolean;
  healthy: boolean;
  structurallyCanonical: boolean;
  targetCanonical: boolean;
}): ReleaseProcessDecision {
  if (!input.registered) {
    return { action: 'reconcile', reason: 'unregistered' };
  }
  if (!input.healthy) {
    return { action: 'reconcile', reason: 'unhealthy' };
  }
  if (!input.structurallyCanonical) {
    return { action: 'reconcile', reason: 'definition-drift' };
  }
  if (input.sameRelease && input.previouslyVerified && input.targetCanonical) {
    return { action: 'skip', reason: 'verified-same-target' };
  }
  if (!input.targetCanonical) {
    return { action: 'reconcile', reason: 'target-binding-change' };
  }
  return { action: 'reload', reason: 'same-target-refresh' };
}
