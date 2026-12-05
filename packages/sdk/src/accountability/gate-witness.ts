import { randomUUID } from 'node:crypto';
import { appendFile, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { sha256Hex } from '../canonical-json.ts';
import { readTextOrNull } from '../fs-presence.ts';
import type { GateQuality } from '../gate-attestation.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../wire-primitives.ts';
import { gateRunPath, gateWitnessPath } from './gate-lock-paths.ts';
import {
  CONSUMER_GATE_DECLARATION_PATH,
  ConsumerGateDeclarationSchema,
} from './schemas.ts';

/*
 * How a gate run learns that Quality passed in it.
 *
 * The verifier that holds the gate lock writes a run record beside the lock; `devkit-quality
 * check` looks for that record at the root it runs in, and when it passes there it appends one
 * line to the witness file. Neither the gate's commands nor the way they reach Quality are read:
 * a script, a task runner that strips the environment, a nested shell all meet the same file,
 * because the file is found from the directory Quality stands in and not from anything it inherited.
 */

/** Per-step opaque token propagated to gate steps for fail-closed Quality witness attribution. */
export const GATE_STEP_TOKEN_ENV = 'DEVKIT_GATE_STEP_TOKEN';

const GateRunRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  nonce: z.uuid(),
  /** The real path of the consumer root the run belongs to. */
  root: z.string().min(1),
  startedAt: UtcInstantSchema,
});

const QualityWitnessSchema = z.strictObject({
  nonce: z.uuid(),
  cwd: z.string().min(1),
  version: z.string().min(1),
  passportDigest: Sha256HexSchema,
  stepToken: z.string().min(1).optional(),
});
export type QualityWitnessRecord = z.infer<typeof QualityWitnessSchema>;

export type GateRun = {
  /** What the witnesses of this run, and only this run, say once its commands have finished. */
  quality(): Promise<GateQuality>;
  /** All valid witness records appended for this run and root, in append order. */
  witnessRecords(): Promise<readonly QualityWitnessRecord[]>;
  /** Removes the run record and the witnesses; whatever the run proved is in the attestation. */
  close(): Promise<void>;
};

/**
 * Starts the run record of the gate the caller holds the lock of. A record or a witness an earlier
 * run left behind (a verifier that was killed) is replaced: the new nonce is the only one read.
 */
export async function openGateRun(input: {
  root: string;
  attestationPath: string;
}): Promise<GateRun> {
  const root = await realpath(input.root);
  const nonce = randomUUID();
  const witnesses = gateWitnessPath(input.attestationPath);
  const record = GateRunRecordSchema.parse({
    schemaVersion: 1,
    nonce,
    root,
    startedAt: new Date().toISOString(),
  });
  await writeFileAtomic(witnesses, '', { mode: 0o600 });
  await writeFileAtomic(
    gateRunPath(input.attestationPath),
    `${JSON.stringify(record)}\n`,
    { mode: 0o600 },
  );
  const readRecords = async (): Promise<readonly QualityWitnessRecord[]> =>
    (await readFile(witnesses, 'utf8'))
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => QualityWitnessSchema.parse(JSON.parse(line)))
      .filter((witness) => witness.nonce === nonce && witness.cwd === root);
  return {
    async quality() {
      const [found] = await readRecords();
      return found === undefined
        ? { witnessed: false }
        : {
            witnessed: true,
            cwd: found.cwd,
            version: found.version,
            passportDigest: found.passportDigest,
          };
    },
    witnessRecords: readRecords,
    async close() {
      await rm(gateRunPath(input.attestationPath), { force: true });
      await rm(witnesses, { force: true });
    },
  };
}

/**
 * The run of the root Quality stands in, or `null` when no gate run of that root is going on.
 *
 * A directory with no gate declaration, a declaration that does not parse and a declaration with no
 * run record are all "no run": Quality is used in many places that have no gate. A run record that
 * is there and cannot be read is corruption of the run, and is refused.
 */
async function activeRun(
  root: string,
): Promise<{ attestationPath: string; nonce: string } | null> {
  const declaration = ConsumerGateDeclarationSchema.safeParse(
    parseJson(await readTextOrNull(path.join(root, CONSUMER_GATE_DECLARATION_PATH))),
  );
  if (!declaration.success) return null;
  const attestationPath = path.resolve(root, declaration.data.attestationPath);
  if (!attestationPath.startsWith(`${root}${path.sep}`)) return null;
  const text = await readTextOrNull(gateRunPath(attestationPath));
  if (text === null) return null;
  const record = GateRunRecordSchema.parse(JSON.parse(text));
  return record.root === root ? { attestationPath, nonce: record.nonce } : null;
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    // tolerates: a gate declaration that is not JSON is "no gate here", the same as no declaration; Quality is used in many places with no gate, and verify refuses the broken declaration on its own.
    return null;
  }
}

/**
 * Called by a passing `devkit-quality check`: records the witness when a gate run of this
 * very directory is going on, and says whether it did. Outside a run, or in any directory but the
 * root of one, it writes nothing.
 */
export async function recordQualityWitness(input: {
  cwd: string;
  version: string;
  passportText: string;
  environment?: Readonly<Record<string, string | undefined>>;
}): Promise<'recorded' | 'no-active-run'> {
  const root = await realpath(input.cwd);
  const run = await activeRun(root);
  if (run === null) return 'no-active-run';
  const rawToken = (input.environment ?? Bun.env)[GATE_STEP_TOKEN_ENV]?.trim();
  const witness = QualityWitnessSchema.parse({
    nonce: run.nonce,
    cwd: root,
    version: input.version,
    passportDigest: sha256Hex(input.passportText),
    ...(rawToken ? { stepToken: rawToken } : {}),
  });
  await appendFile(gateWitnessPath(run.attestationPath), `${JSON.stringify(witness)}\n`, {
    mode: 0o600,
  });
  return 'recorded';
}
