import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalDigest } from './canonical-json.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { isMissing } from './fs-presence.ts';
import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from './wire-primitives.ts';

/**
 * What a gate result is allowed to depend on besides the source it read.
 *
 * A gate re-run on a different runtime is a different experiment, so the
 * identity is part of the attestation and a mismatch forbids reuse.
 */
export const GateToolIdentitySchema = z.object({
  runtime: z.string().min(1),
  version: z.string().min(1),
  runtimeProbe: z
    .object({ command: z.string().min(1), output: z.string() })
    .nullable()
    .default(null),
});
export type GateToolIdentity = z.infer<typeof GateToolIdentitySchema>;

const GateCommandResultSchema = z.object({
  command: z.string().min(1),
  exitCode: z.literal(0),
});

export const GateStepResultSchema = z.strictObject({
  name: z.string().min(1).max(200),
  command: z.string().min(1),
  stepDigest: Sha256HexSchema,
  devkitVersion: z.string().min(1),
  status: z.enum(['executed', 'reused']),
  qualityWitnessed: z.boolean(),
});
export type GateStepResult = z.infer<typeof GateStepResultSchema>;

/**
 * The commit and tree a gate started on, and whether the files it reads differed from that
 * tree (`dirty`). A repository without a commit has neither. Absent from attestations written
 * before 0.205.0; the digest is what decides reuse either way.
 */
export const GateSourceSchema = z.strictObject({
  commit: GitShaSchema.nullable(),
  tree: GitShaSchema.nullable(),
  dirty: z.boolean(),
});
export type GateSource = z.infer<typeof GateSourceSchema>;

/**
 * Whether `devkit-quality check` finished with exit 0 at the consumer root during the run.
 *
 * It is the run's own witness and not a reading of the commands: Quality, started by whatever the
 * gate is made of (a script, a task runner, a nested shell), found the run of this root and wrote
 * down where it stood, which release it was and which passport it judged by. A run that produced
 * no such witness says `witnessed: false`; whether the gate ought to have one is the doctor's word.
 */
export const GateQualitySchema = z.discriminatedUnion('witnessed', [
  z.strictObject({
    witnessed: z.literal(true),
    /** The real path of the directory Quality ran in, which is the consumer root. */
    cwd: z.string().min(1),
    version: z.string().min(1),
    passportDigest: Sha256HexSchema,
  }),
  z.strictObject({ witnessed: z.literal(false) }),
]);
export type GateQuality = z.infer<typeof GateQualitySchema>;

/**
 * Consumer-owned proof that one ordered set of gate commands ran to completion
 * over one exact set of gate-impacting files.
 *
 * It carries no logs: logs are large, they leak secrets, and nothing here needs
 * them. What it must carry is everything that decides whether the result still
 * applies — the digest of the inputs, the commands in order, and the runtime.
 */
const GateAttestationSchema = z.object({
  schemaVersion: z.literal(3),
  gateDigest: Sha256HexSchema,
  /** Pre-command input digest, equal to gateDigest only after a stable run. */
  inputDigest: Sha256HexSchema.optional(),
  commands: z.array(z.string().min(1)).min(1),
  toolIdentity: GateToolIdentitySchema,
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  results: z.array(GateCommandResultSchema).min(1),
  stepResults: z.array(GateStepResultSchema).min(1).optional(),
  source: GateSourceSchema.optional(),
  quality: GateQualitySchema,
  attestationDigest: Sha256HexSchema,
});
export type GateAttestation = z.infer<typeof GateAttestationSchema>;

export function gateToolIdentity(runtimeProbe?: {
  command: string;
  output: string;
}): GateToolIdentity {
  return {
    runtime: 'bun',
    version: Bun.version,
    runtimeProbe: runtimeProbe ?? null,
  };
}

function attestationDigest(content: Omit<GateAttestation, 'attestationDigest'>): string {
  return canonicalDigest(content);
}

function assertAttestationIntact(value: unknown): void {
  const wire = z.record(z.string(), z.unknown()).parse(value);
  const stored = Sha256HexSchema.parse(wire.attestationDigest);
  const content = { ...wire };
  delete content.attestationDigest;
  if (canonicalDigest(content) !== stored) {
    throw new Error('Gate attestation digest mismatch');
  }
}

/**
 * The stored attestation, or `null` when there is none of the current schema.
 *
 * A schema 2 attestation is `null` as well: it records that the commands ran and says nothing of
 * whether Quality was among them, so it is neither read as a witness nor completed with a guess.
 * The gate runs again and writes schema 3; `verifySelf` is the one command that does.
 */
export async function readGateAttestation(file: string): Promise<GateAttestation | null> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) {
      return null;
    }
    throw error;
  }
  const wire = JSON.parse(raw);
  assertAttestationIntact(wire);
  const form = z.looseObject({ schemaVersion: z.literal(1) }).safeParse(wire);
  if (form.success)
    throw new Error(
      `gate-attestation-retired: ${file} is a schema 1 attestation, which names no source tree and proves nothing about the tree that is there; run the gate again to write schema 3`,
    );
  if (z.looseObject({ schemaVersion: z.literal(2) }).safeParse(wire).success) return null;
  return GateAttestationSchema.parse(wire);
}

/** What makes a stored gate run a different experiment from the one declared now. */
export type GateExperimentRefusal = {
  code: 'commands-changed' | 'runtime-changed';
  reason: string;
};

/**
 * Whether `attestation` ran the commands declared now on the runtime this machine has now, or
 * `null` when it did. One answer for reusing a gate and for admitting a candidate it proved.
 */
export function gateExperimentRefusal(input: {
  attestation: GateAttestation;
  commands: readonly string[];
  toolIdentity: GateToolIdentity;
}): GateExperimentRefusal | null {
  const { attestation, commands, toolIdentity } = input;
  if (
    attestation.commands.length !== commands.length ||
    attestation.commands.some((command, index) => command !== commands[index])
  ) {
    return { code: 'commands-changed', reason: 'required checks changed' };
  }
  if (
    attestation.toolIdentity.runtime !== toolIdentity.runtime ||
    attestation.toolIdentity.version !== toolIdentity.version ||
    attestation.toolIdentity.runtimeProbe?.command !==
      toolIdentity.runtimeProbe?.command ||
    attestation.toolIdentity.runtimeProbe?.output !== toolIdentity.runtimeProbe?.output
  ) {
    return { code: 'runtime-changed', reason: 'runtime identity changed' };
  }
  return null;
}

/**
 * Why a stored attestation may not be reused, or `null` when it may be.
 *
 * Returning the reason rather than a boolean is deliberate: the CLI has to be
 * able to say *why* a gate is running again, otherwise every unexpected re-run
 * turns into a guessing game.
 */
export function gateReuseRefusal(input: {
  attestation: GateAttestation | null;
  gateDigest: string;
  commands: readonly string[];
  toolIdentity: GateToolIdentity;
  /** The DevKit asking; a run Quality witnessed on another one is not reused. */
  devkitVersion: string;
}): string | null {
  if (!input.attestation) return 'no attestation recorded yet';
  if (input.attestation.gateDigest !== input.gateDigest) {
    return 'gate-impacting source changed';
  }
  if (input.attestation.inputDigest !== input.attestation.gateDigest) {
    return 'gate source stability was not proven; run the complete gate again';
  }
  const experiment = gateExperimentRefusal({
    attestation: input.attestation,
    commands: input.commands,
    toolIdentity: input.toolIdentity,
  });
  if (experiment) return experiment.reason;
  if (
    input.attestation.quality.witnessed &&
    input.attestation.quality.version !== input.devkitVersion
  )
    return `DevKit changed from ${input.attestation.quality.version} to ${input.devkitVersion}`;
  return null;
}

/**
 * Publish an attestation only once every command has already succeeded.
 *
 * The write is atomic, so a reader never observes a half written file and an
 * interrupted run leaves no trusted evidence behind.
 */
export async function publishGateAttestation(
  file: string,
  content: Omit<GateAttestation, 'attestationDigest'>,
): Promise<GateAttestation> {
  const attestation = GateAttestationSchema.parse({
    ...content,
    attestationDigest: attestationDigest(content),
  });
  await mkdirExactMode(path.dirname(file), { mode: 0o750, recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(attestation, null, 2)}\n`, {
    mode: 0o640,
  });
  return attestation;
}
