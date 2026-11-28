import path from 'node:path';
import { sha256Hex } from '../../src/canonical-json.ts';
import { OffsetInstantSchema } from '../../src/wire-primitives.ts';
import { fieldOf } from './backlog-contract-corpus.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { DATE } from './document-time.ts';
import {
  type OwnerAcceptedHistory,
  OwnerAcceptedHistorySchema,
} from './owner-accepted-history-contract.ts';
import { readDeclaredRepositoryFile } from './repository-declared-file.ts';

export interface AcceptedHistoricalFinding {
  finding: BacklogFinding;
  decision: OwnerAcceptedHistory;
}

const digest = (bytes: Buffer) => sha256Hex(bytes);

function historicalInstant(text: string): number | null {
  const created = fieldOf(text, 'created');
  if (created === null) return null;
  // A date alone cannot locate a historical event before a decision on that day.
  const value = DATE.test(created)
    ? `${created}T23:59:59.999-12:00`
    : created.replace(/ (\d{2}:\d{2}) ([+-]\d{2}:\d{2})$/, 'T$1:00$2');
  const parsed = OffsetInstantSchema.safeParse(value);
  return parsed.success ? Date.parse(parsed.data) : null;
}

/** Decisions are repository-owned assertions; digests bind bytes, not human identity. */
export async function acceptHistoricalFindings(input: {
  root: string;
  tasks: ReadonlyMap<string, string>;
  decisions: readonly OwnerAcceptedHistory[];
  findings: BacklogFinding[];
  unsettleable: BacklogFinding[];
}): Promise<AcceptedHistoricalFinding[]> {
  const accepted: AcceptedHistoricalFinding[] = [];
  const seen = new Set<string>();
  for (const raw of input.decisions) {
    const decision = OwnerAcceptedHistorySchema.parse(raw);
    const refuse = (reason: string): never => {
      throw new Error(`owner-accepted-history-invalid: ${decision.task}: ${reason}`);
    };
    if (seen.has(decision.task)) refuse('duplicate decision');
    seen.add(decision.task);
    const matches = [...input.tasks].filter(
      ([file]) => path.basename(file) === decision.task,
    );
    const [match] = matches;
    if (matches.length !== 1 || match === undefined)
      refuse('task must resolve to exactly one canonical file');
    if (match === undefined) continue;
    const [file, text] = match;
    const bytes = await readDeclaredRepositoryFile(input.root, file);
    if (digest(bytes) !== decision.sha256 || bytes.toString('utf8') !== text)
      refuse('task digest mismatch');
    const evidence = await readDeclaredRepositoryFile(input.root, decision.evidence.file);
    if (digest(evidence) !== decision.evidence.sha256)
      refuse('decision evidence digest mismatch');
    const created = historicalInstant(text);
    const at = Date.parse(decision.acceptedAt);
    if (at > Date.now()) refuse('decision is in the future');
    if (created === null || created >= at)
      refuse('task must provably predate the decision');
    const candidates = [input.findings, input.unsettleable].flatMap((lane) =>
      lane.filter(
        (finding) =>
          finding.file === file &&
          finding.reason === decision.rule &&
          finding.token === decision.token,
      ),
    );
    const [finding] = candidates;
    if (candidates.length !== 1 || finding === undefined)
      refuse('decision must match exactly one missing authored finding');
    if (finding === undefined) continue;
    for (const lane of [input.findings, input.unsettleable]) {
      const index = lane.indexOf(finding);
      if (index >= 0) lane.splice(index, 1);
    }
    accepted.push({ finding, decision });
  }
  return accepted;
}
