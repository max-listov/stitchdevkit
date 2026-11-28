import {
  observeProcessInstance,
  type ProcessInstance,
  ProcessInstanceSchema,
  probeProcessOwner,
} from 'stitchkit/process';
import { holderIsGone, type ProcessOwnerProbe } from '../process/process-owner-probe.ts';

/** What a test may replace about the machine; production leaves both unset. */
export interface ProcessInstanceProbe {
  probeOwner?: ProcessOwnerProbe;
  readProcessIdentity?: (pid: number) => Promise<ProcessInstance | null>;
}

/** The OS lifetime of the process an admission is recorded for, or `null` when it cannot be read. */
export async function observeAdmissionProcess(
  pid: number,
  probe: ProcessInstanceProbe,
): Promise<ProcessInstance | null> {
  if (probe.readProcessIdentity)
    return ProcessInstanceSchema.nullable().parse(await probe.readProcessIdentity(pid));
  const observed = await observeProcessInstance(pid);
  return observed.state === 'observed' ? observed.instance : null;
}

/** Unknown evidence retains a slot; only proven absence or another lifetime releases it. */
export async function admissionProcessIsHeld(
  entry: { pid: number; process: ProcessInstance },
  probe: ProcessInstanceProbe,
): Promise<boolean> {
  return !(await holderIsGone(
    probe.probeOwner ?? probeProcessOwner,
    entry.pid,
    entry.process,
  ));
}
