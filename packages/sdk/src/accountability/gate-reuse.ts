import path from 'node:path';
import { devkitVersion } from '../devkit-version.ts';
import {
  type GateAttestation,
  gateReuseRefusal,
  gateToolIdentity,
  readGateAttestation,
} from '../gate-attestation.ts';
import type { GateToolIdentity } from '../gate-tool-identity.ts';
import { gateInputDigest } from './digests.ts';
import { gateLockFiles } from './gate-lock-paths.ts';
import type { GateDeclaration, LoadedSelf } from './inspect.ts';
import { consumerShellCommand, metadataOutput } from './support.ts';

/*
 * The gate declaration is deliberately NOT excluded: changing the declared
 * commands or impact is a change of the experiment, so it must move the gate
 * digest and invalidate reuse.
 */
export function excludedFromDigest(loaded: GateDeclaration): string[] {
  return [
    loaded.receiptPath,
    loaded.attestationPath,
    ...gateLockFiles(loaded.attestationPath),
  ]
    .map((file) => path.relative(loaded.root, file))
    .map((file) => file.replaceAll('\\', '/'));
}

/**
 * The runtime a gate run on this machine would have now: Bun's version and, when the declaration
 * names a probe, its output. A probe that fails refuses rather than reading as a different runtime.
 */
export async function currentGateToolIdentity(
  declaration: GateDeclaration,
): Promise<GateToolIdentity> {
  const probe = declaration.gate.runtimeProbe;
  if (!probe) return gateToolIdentity();
  const output = await metadataOutput(consumerShellCommand(probe), declaration.root);
  if (output.exitCode !== 0) throw new Error(`Runtime identity probe failed: ${probe}`);
  return gateToolIdentity({ command: probe, output: output.output });
}

/**
 * Whether the gate attestation on this machine may stand for the working tree as it is now: a
 * reusable decision always carries the attestation it reuses, a refusal says why.
 */
export type GateReuseDecision = {
  gateDigest: string;
  toolIdentity: GateToolIdentity;
} & (
  | { refusal: null; attestation: GateAttestation }
  | { refusal: string; attestation: GateAttestation | null }
);

/**
 * The one decision about reusing a recorded gate run. It reads the tree, the attestation and the
 * runtime probe and writes nothing, so it is asked without the gate lock as well as under it: the
 * attestation is replaced atomically, so the read sees one whole record.
 */
export async function gateReuseDecision(loaded: LoadedSelf): Promise<GateReuseDecision> {
  const gateDigest = await gateInputDigest({
    root: loaded.root,
    excludedPaths: excludedFromDigest(loaded),
    excludedPatterns: loaded.gate.impact.excludedPaths,
  });
  const attestation = await readGateAttestation(loaded.attestationPath);
  const toolIdentity = await currentGateToolIdentity(loaded);
  const refusal = gateReuseRefusal({
    attestation,
    gateDigest,
    commands: loaded.gate.commands,
    toolIdentity,
    devkitVersion: devkitVersion(),
  });
  if (refusal === null && attestation !== null)
    return { gateDigest, toolIdentity, refusal, attestation };
  return {
    gateDigest,
    toolIdentity,
    attestation,
    refusal: refusal ?? 'no attestation recorded yet',
  };
}
