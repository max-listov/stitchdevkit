import type {
  ReleaseProcessActivationPlan,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import {
  APPLICATION_ACTIVATION_CONTEXT_ENV,
  type ApplicationActivationContext,
  type ApplicationActivationCoordinator,
  MAX_ACTIVATION_CONTEXT_BYTES,
} from '../managed-application/application-activation-context.ts';
import { applicationActivationSource } from '../managed-application/application-activation-source.ts';

export async function preparePm2ApplicationActivation(
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationPlan,
  coordinator: ApplicationActivationCoordinator | undefined,
): Promise<Record<string, string>> {
  if (!coordinator) return { [APPLICATION_ACTIVATION_CONTEXT_ENV]: '{}' };
  if (
    !Number.isInteger(coordinator.timeoutMs) ||
    coordinator.timeoutMs < 1 ||
    coordinator.timeoutMs > 30000
  )
    throw new Error('application-activation-coordinator-timeout-invalid');
  const activation = context.activation;
  if (!activation?.invocationId) {
    console.log(
      JSON.stringify({
        applicationActivation: 'unknown',
        reason: 'attempt-context-unavailable',
      }),
    );
    return { [APPLICATION_ACTIVATION_CONTEXT_ENV]: '{}' };
  }
  const successors: Record<string, ApplicationActivationContext> = {};
  const requests: Parameters<ApplicationActivationCoordinator['prepare']>[0][] = [];
  const controller = new AbortController();
  for (const processName of input.selectedProcesses) {
    if (input.actions[processName] === 'skip') continue;
    const binding = input.bindings[processName];
    if (!binding) throw new Error('application-activation-binding-missing');
    const before = input.before[processName];
    const predecessor =
      before?.pid && before.startTime?.status === 'known'
        ? await applicationActivationSource({
            activation,
            releaseRoot: before.releaseRoot,
            releaseSha: before.releaseSha,
            processName,
            kind: 'admission-stopped',
            expectedEpoch: { pid: before.pid, startTime: before.startTime },
          })
        : null;
    const successor = await applicationActivationSource({
      activation,
      releaseRoot: binding.releaseRoot,
      releaseSha: binding.sha,
      processName,
      kind: 'ready',
      expectedEpoch: null,
    });
    if (successor) successors[processName] = successor;
    requests.push({
      activation,
      processName,
      predecessor,
      successor,
      signal: controller.signal,
    });
  }
  const encoded = JSON.stringify(successors);
  if (Buffer.byteLength(encoded) > MAX_ACTIVATION_CONTEXT_BYTES)
    throw new Error('application-activation-context-oversized');
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(requests.map((request) => coordinator.prepare(Object.freeze(request)))),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new Error('application-activation-coordinator-timeout'));
        }, coordinator.timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
  return { [APPLICATION_ACTIVATION_CONTEXT_ENV]: encoded };
}
