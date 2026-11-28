import { observeProcessInstance, probeProcessOwner } from 'stitchkit/process';

/** Candidate activation requires native lifetime evidence from its own compiled graph. */
export async function assertNodeNativeProcessProof(
  readers: {
    observe?: typeof observeProcessInstance;
    probe?: typeof probeProcessOwner;
  } = {},
): Promise<void> {
  const observed = await (readers.observe ?? observeProcessInstance)(process.pid);
  if (observed.state !== 'observed')
    throw new Error('node-native-process-proof-unavailable', { cause: observed.cause });
  const owner = await (readers.probe ?? probeProcessOwner)(
    process.pid,
    observed.instance,
  );
  if (owner.identity !== 'matched' || owner.liveness !== 'alive')
    throw new Error('node-native-process-proof-refused', { cause: owner.cause });
}
