import type { RuntimeTarget } from '../../contract/runtime-owner.ts';
import { readLinuxProcessIdentity } from '../../run/project/project-run-process.ts';

export type ProcessTarget = Extract<RuntimeTarget, { kind: 'process' | 'shell' }>;

/** What the Linux process adapter is built from. */
export interface LinuxProcessConfig {
  nodeId: string;
  bootId: () => Promise<string>;
  stateRoot: string;
  leaseTtlMs?: number;
  portRange?: { from: number; to: number };
  probePort?: (port: number) => Promise<'free' | 'occupied'>;
}

export function executable(target: ProcessTarget) {
  return target.kind === 'process'
    ? { command: target.executable, args: target.args }
    : { command: target.shell, args: [target.recipePath, ...target.args] };
}

export function targetIdentity(target: ProcessTarget) {
  const selected = executable(target);
  return `${target.kind}:${target.checkoutRoot}:${selected.command}:${target.kind === 'shell' ? target.recipePath : ''}`;
}

export async function processStillMatches(identity: {
  pid: number;
  processGroupId: number;
  birth: string;
}) {
  const current = await readLinuxProcessIdentity(identity.pid);
  return (
    current !== null &&
    current.birth === identity.birth &&
    current.processGroupId === identity.processGroupId
  );
}

/** Whether the declared endpoint answered as declared, and, when it did not, the last thing it did instead. */
type HttpReadiness = { ready: true } | { ready: false; last: string | null };

export async function waitForHttp(input: {
  port: number;
  path: string;
  statuses: readonly number[];
  bodyIncludes?: string;
  timeoutMs: number;
  alive: () => Promise<boolean>;
  signal: AbortSignal;
}): Promise<HttpReadiness> {
  const deadline = Date.now() + input.timeoutMs;
  let last: string | null = null;
  while (!input.signal.aborted && Date.now() < deadline) {
    if (!(await input.alive())) return { ready: false, last: 'the process exited' };
    const response = await fetch(`http:${'//'}127.0.0.1:${input.port}${input.path}`, {
      signal: AbortSignal.timeout(500),
    }).then(
      (answer) => answer,
      (cause: unknown) => {
        last = `the request failed (${cause instanceof Error ? cause.message : String(cause)})`;
        return null;
      },
    );
    if (response && input.statuses.includes(response.status)) {
      if (
        input.bodyIncludes === undefined ||
        (await response.text()).includes(input.bodyIncludes)
      )
        return { ready: true };
      last = `status ${response.status} with a body that lacks the declared text`;
    } else if (response) last = `status ${response.status}`;
    await Bun.sleep(50);
  }
  return { ready: false, last };
}
