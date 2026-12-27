import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { OutputEnvironmentFileMapSchema } from '../build/environment-file-state.ts';
import { isPlainRecord } from '../runtime/generation-contract.ts';
import { ServingCompositionRefusal } from './serving-composition-refusal.ts';

const ServingProcessBindingSchema = z.strictObject({
  sha: GitShaSchema,
  releaseRoot: AbsolutePathSchema,
  outputs: z.record(z.string().min(1), Sha256HexSchema),
  generationDigest: Sha256HexSchema.nullable(),
});
export const ServingCompositionSchema = z.strictObject({
  releaseSha: GitShaSchema,
  processes: z.record(z.string().regex(/^[a-z0-9-]+$/), ServingProcessBindingSchema),
  /**
   * The environment file each output of the serving release was built with, as its metadata
   * records it. Absent when the serving release was prepared before the record existed.
   */
  outputEnvironmentFiles: OutputEnvironmentFileMapSchema.optional(),
});
export type ServingComposition = z.infer<typeof ServingCompositionSchema>;

/**
 * Whether a persisted release marker represents a never-settled first release with no prior
 * serving generation or foreign live process snapshot to protect.
 */
export function isUnsettledInitialRelease(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  if (typeof raw.sha !== 'string' || !GitShaSchema.safeParse(raw.sha).success)
    return false;
  if (raw.previousSha !== null || raw.activatedAt !== null) return false;
  const intent = raw.processActivationIntent;
  if (!isPlainRecord(intent)) return false;
  if (
    !isPlainRecord(intent.previousBindings) ||
    Object.keys(intent.previousBindings).length !== 0
  )
    return false;
  if (!isPlainRecord(intent.before)) return false;
  return Object.values(intent.before).every(
    (entry) => isPlainRecord(entry) && entry.releaseSha === raw.sha,
  );
}

/** Whether a parsed remote projection stdout object reported an unsettled initial release. */
export function isUnsettledInitialProjection(value: unknown): boolean {
  return isPlainRecord(value) && value.unsettledInitial === true;
}

/** Operator-facing detail for an unfinished activation intent on an established release. */
export function unsettledServingMessage(environment?: string): string {
  const scope = environment ? ` in environment "${environment}"` : '';
  const envFlag = environment && environment !== 'production' ? ` -e ${environment}` : '';
  return `the active release${scope} has an unfinished activation intent; inspect with \`devkit releases${envFlag}\`, restore the previous release with \`devkit rollback${envFlag}\`, or settle a healthy live release using the node runner's \`recover-unsettled-activation\` command`;
}

/**
 * A projection of the existing activation record; environment values never leave the host. Given
 * the path of the deployment's environment file as its second argument, it also says the state of
 * that file as `environmentFile`: the SHA-256 of its bytes, or `absent`.
 */
export const SERVING_COMPOSITION_PROJECTION = `
const file = Bun.argv[1];
const environmentPath = Bun.argv[2];
const fail = (code) => { process.stderr.write(code + '\\n'); process.exit(1); };
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
let raw;
try { raw = await Bun.file(file).json(); } catch { fail('serving-composition-invalid'); }
if (!isRecord(raw) || typeof raw.sha !== 'string' || !/^[0-9a-f]{40}$/.test(raw.sha)) fail('serving-composition-invalid');
if (raw.processActivationIntent != null) {
  const intent = raw.processActivationIntent;
  const initial = raw.previousSha === null && raw.activatedAt === null
    && isRecord(intent)
    && isRecord(intent.previousBindings) && Object.keys(intent.previousBindings).length === 0
    && isRecord(intent.before) && Object.values(intent.before).every((e) => isRecord(e) && e.releaseSha === raw.sha);
  if (initial) { console.log(JSON.stringify({ unsettledInitial: true })); process.exit(0); }
  fail('serving-composition-unsettled');
}
const bindings = isRecord(raw.processActivation) ? raw.processActivation.bindings : null;
if (!isRecord(bindings)) fail('serving-composition-evidence-missing');
let environmentFile;
if (environmentPath) {
  try {
    const environment = Bun.file(environmentPath);
    environmentFile = (await environment.exists())
      ? new Bun.CryptoHasher('sha256').update(await environment.arrayBuffer()).digest('hex')
      : 'absent';
  } catch { fail('serving-composition-environment-unreadable'); }
}
try {
  console.log(JSON.stringify({releaseSha: raw.sha, processes: Object.fromEntries(
    Object.entries(bindings).map(([name, binding]) => [name, {
      sha: binding.sha, releaseRoot: binding.releaseRoot, outputs: binding.outputs,
      generationDigest: binding.runtimeGeneration?.digest ?? null,
    }])
  ),
  ...(isRecord(raw.outputEnvironmentFiles) ? { outputEnvironmentFiles: raw.outputEnvironmentFiles } : {}),
  ...(environmentFile === undefined ? {} : { environmentFile })}));
} catch { fail('serving-composition-invalid'); }
`;

const PersistedBindingSchema = z.object({
  sha: ServingProcessBindingSchema.shape.sha,
  releaseRoot: ServingProcessBindingSchema.shape.releaseRoot,
  outputs: ServingProcessBindingSchema.shape.outputs,
  runtimeGeneration: z.object({ digest: Sha256HexSchema }).nullish(),
});
const PersistedServingSchema = z.object({
  sha: GitShaSchema,
  processActivationIntent: z.null().optional(),
  processActivation: z.object({ bindings: z.record(z.string(), PersistedBindingSchema) }),
  outputEnvironmentFiles: OutputEnvironmentFileMapSchema.optional(),
});

type ServingCompositionState =
  | { status: 'none' }
  | { status: 'unsettled-initial'; sha: string }
  | { status: 'settled'; composition: ServingComposition };

export async function readServingCompositionState(
  runtimeRoot: string,
  environment?: string,
): Promise<ServingCompositionState> {
  let raw: unknown;
  try {
    raw = JSON.parse(
      await readFile(path.join(runtimeRoot, 'current', '.release.json'), 'utf8'),
    );
  } catch (error) {
    if (isMissing(error)) return { status: 'none' };
    throw new ServingCompositionRefusal(
      'serving-composition-invalid',
      'cannot read the active release marker',
      { cause: error },
    );
  }
  if (!isPlainRecord(raw))
    throw new ServingCompositionRefusal(
      'serving-composition-invalid',
      'the active release marker has invalid process bindings',
    );
  const sha = GitShaSchema.safeParse(raw.sha);
  if (!sha.success)
    throw new ServingCompositionRefusal(
      'serving-composition-invalid',
      'the active release marker has invalid process bindings',
      { cause: sha.error },
    );
  if (raw.processActivationIntent !== null && raw.processActivationIntent !== undefined) {
    if (isUnsettledInitialRelease(raw))
      return { status: 'unsettled-initial', sha: sha.data };
    throw new ServingCompositionRefusal(
      'serving-composition-unsettled',
      unsettledServingMessage(environment),
    );
  }
  const parsed = PersistedServingSchema.safeParse(raw);
  if (!parsed.success)
    throw new ServingCompositionRefusal(
      'serving-composition-invalid',
      'the active release marker has invalid process bindings',
      { cause: parsed.error },
    );
  const record = parsed.data;
  const composition = ServingCompositionSchema.safeParse({
    releaseSha: record.sha,
    processes: Object.fromEntries(
      Object.entries(record.processActivation.bindings).map(([name, binding]) => [
        name,
        {
          sha: binding.sha,
          releaseRoot: binding.releaseRoot,
          outputs: binding.outputs,
          generationDigest: binding.runtimeGeneration?.digest ?? null,
        },
      ]),
    ),
    ...(record.outputEnvironmentFiles
      ? { outputEnvironmentFiles: record.outputEnvironmentFiles }
      : {}),
  });
  if (!composition.success)
    throw new ServingCompositionRefusal(
      'serving-composition-invalid',
      'the active release marker has invalid process identities',
      { cause: composition.error },
    );
  return { status: 'settled', composition: composition.data };
}

export async function readServingComposition(
  runtimeRoot: string,
): Promise<ServingComposition | null> {
  const state = await readServingCompositionState(runtimeRoot);
  return state.status === 'settled' ? state.composition : null;
}
