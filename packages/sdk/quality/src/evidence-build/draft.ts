import { z } from 'zod';
import {
  EVIDENCE_VERSION,
  type EvidenceManifest,
  EvidenceManifestSchema,
  evidenceManifestProblems,
} from '../evidence/schema.ts';
import { asciiSlug } from './slug.ts';
import { runTool } from './tools.ts';

/** What a screen recorder writes and the contract does not take: the builder makes an mp4 of it. */
const RECORDING = /\.(?:mov|mkv|avi|m4v)$/iu;

/* What the builder fills in, and no more: the rest of a draft is judged by the contract itself. */
const DraftItemSchema = z.looseObject({
  id: z.unknown().optional(),
  name: z.string(),
  shots: z.array(z.looseObject({ file: z.string() })).min(1),
});
const DraftRoundSchema = z.looseObject({
  id: z.unknown().optional(),
  capturedAt: z.string(),
  source: z.unknown().optional(),
  items: z.array(DraftItemSchema).min(1),
});
const DraftManifestSchema = z.looseObject({ rounds: z.array(DraftRoundSchema).min(1) });
type DraftRound = z.infer<typeof DraftRoundSchema>;

export const isRecording = (file: string): boolean => RECORDING.test(file);

const FRESH_MS = 48 * 3_600_000;
const CAPTURED_AT =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/u;

/**
 * Whether a round is no older than two days. `HEAD` is the commit of its shots only while it is fresh: a manifest
 * built days later would name code the shots never saw. A time nobody can read is not fresh.
 */
export function capturedRecently(capturedAt: string, now: number): boolean {
  const [, day, time, zone = 'Z'] = CAPTURED_AT.exec(capturedAt.trim()) ?? [];
  if (day === undefined || time === undefined) return false;
  const offset = zone.replace(/^([+-]\d{2})(\d{2})$/u, '$1:$2');
  const at = Date.parse(`${day}T${time}:00${offset}`);
  return Number.isFinite(at) && Math.abs(now - at) <= FRESH_MS;
}

/** Round and item ids where the author wrote none; what is written stays, because verdicts hold on to it. */
function withIds(round: DraftRound, index: number): DraftRound {
  const taken = new Set(round.items.map(({ id }) => id));
  const items = round.items.map((item) => {
    if (item.id !== undefined) return item;
    const file = (item.shots[0]?.file ?? '').replace(/\.[^.]+$/u, '');
    const base = (
      asciiSlug(item.name) ||
      asciiSlug(file.replace(/^(?:before|after)[-_]?/u, '')) ||
      'item'
    ).slice(0, 56);
    let id = base;
    for (let copy = 2; taken.has(id); copy += 1) id = `${base}-${copy}`;
    taken.add(id);
    return { ...item, id };
  });
  return { ...round, id: round.id ?? `r${index + 1}`, items };
}

async function headOf(root: string) {
  const commit = await runTool(['git', '-C', root, 'rev-parse', 'HEAD']);
  if (!commit.ok) return null;
  const branch = await runTool(['git', '-C', root, 'rev-parse', '--abbrev-ref', 'HEAD']);
  return {
    commit: commit.out,
    ...(branch.ok && branch.out !== 'HEAD' ? { branch: branch.out } : {}),
  };
}

const refusal = (problems: readonly string[]): Error =>
  new Error(`evidence-not-in-form:\n${problems.map((line) => `- ${line}`).join('\n')}`);

/**
 * A manifest from the draft its author wrote: the path of the task, the ids and the commit of the last round are filled
 * in, and the contract judges it before any file is touched. A recording is judged by the mp4 it becomes, and keeps the
 * name it has now.
 */
export async function completeDraft(
  raw: unknown,
  input: { readonly task: string; readonly root: string; readonly now: number },
): Promise<EvidenceManifest> {
  const draft = DraftManifestSchema.safeParse(raw);
  if (!draft.success || Reflect.get(draft.data, 'version') !== EVIDENCE_VERSION)
    throw refusal(evidenceManifestProblems(raw));
  const rounds = draft.data.rounds.map(withIds);
  const last = rounds.at(-1);
  if (last && last.source === undefined && capturedRecently(last.capturedAt, input.now)) {
    const source = await headOf(input.root);
    if (source !== null) last.source = source;
  }
  const recordings = new Map<object, string>();
  const manifest = {
    ...draft.data,
    task: input.task,
    rounds: rounds.map((round) => ({
      ...round,
      items: round.items.map((item) => ({
        ...item,
        shots: item.shots.map((shot) => ({
          ...shot,
          file:
            round === last && isRecording(shot.file)
              ? shot.file.replace(RECORDING, '.mp4')
              : shot.file,
        })),
      })),
    })),
  };
  const judged = EvidenceManifestSchema.safeParse(manifest);
  if (!judged.success) throw refusal(evidenceManifestProblems(manifest));
  for (const [i, item] of (last?.items ?? []).entries())
    for (const [k, { file }] of item.shots.entries()) {
      const shot = judged.data.rounds.at(-1)?.items[i]?.shots[k];
      if (shot && isRecording(file)) recordings.set(shot, file);
    }
  for (const round of judged.data.rounds)
    for (const { shots } of round.items)
      for (const shot of shots) shot.file = recordings.get(shot) ?? shot.file;
  return judged.data;
}
