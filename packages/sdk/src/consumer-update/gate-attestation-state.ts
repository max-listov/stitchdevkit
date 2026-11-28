import path from 'node:path';
import { z } from 'zod';
import {
  CONSUMER_GATE_DECLARATION_PATH,
  ConsumerGateDeclarationSchema,
} from '../accountability/schemas.ts';
import { readTextOrNull } from '../fs-presence.ts';
import { readGateAttestation } from '../gate-attestation.ts';
import { parseJsonOrNull } from '../json-text.ts';

const DEFAULT_ATTESTATION_PATH = '.devkit/gates.json';

/**
 * Whether the consumer holds a gate attestation of the schema this DevKit reads, found when the
 * result was made. `devkit-verify` is the one command that writes it.
 */
export const GateAttestationStateSchema = z.strictObject({
  /** The attestation file, relative to the consumer root. */
  path: z.string().min(1),
  current: z.boolean(),
});
export type GateAttestationState = z.infer<typeof GateAttestationStateSchema>;

/**
 * The state of the consumer's gate attestation, read by the one reader the doctor and the gate use.
 * No attestation, one of an older schema and one that cannot be read are all "not current": the
 * answer to each is to run the verification again, which writes a fresh one.
 */
export async function inspectGateAttestation(
  consumerRoot: string,
): Promise<GateAttestationState> {
  const declaration = ConsumerGateDeclarationSchema.safeParse(
    parseJsonOrNull(
      (await readTextOrNull(path.join(consumerRoot, CONSUMER_GATE_DECLARATION_PATH))) ??
        '',
    ),
  );
  const relative = declaration.success
    ? declaration.data.attestationPath
    : DEFAULT_ATTESTATION_PATH;
  const file = path.resolve(consumerRoot, relative);
  if (!file.startsWith(`${path.resolve(consumerRoot)}${path.sep}`))
    return { path: relative, current: false };
  try {
    return { path: relative, current: (await readGateAttestation(file)) !== null };
  } catch {
    // tolerates: an attestation that is retired, damaged or unreadable is not current; verifying again replaces it.
    return { path: relative, current: false };
  }
}

/** The line that says the verification is also what writes the attestation, or `null` when it is current. */
export function gateAttestationNotice(
  state: GateAttestationState | undefined,
): string | null {
  if (state === undefined || state.current) return null;
  return `The gate attestation ${state.path} is not of the current schema (3), or does not exist: it records whether Quality ran, and \`devkit-verify\` is the command that writes it. Until it runs, doctor reports \`quality-gate\` failed.`;
}
