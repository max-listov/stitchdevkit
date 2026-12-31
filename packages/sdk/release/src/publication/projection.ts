import {
  PUBLICATION_STAGE_DETAIL_MAX,
  type PublicationRun,
} from './observation-contract.ts';

/** One line an operator can read without opening the record. */
export function describePublicationRun(run: PublicationRun): string {
  const where = `${run.identity.packageName}@${run.version} → ${run.identity.registry}`;
  const measured =
    run.durationMs === null ? '' : ` in ${Math.round(run.durationMs / 1000)}s`;
  if (run.state === 'failed') return `✗ ${where} failed at ${run.stage}${measured}`;
  if (run.state === 'superseded') return `↪ ${where} superseded before publication`;
  if (run.state === 'running') {
    if (run.pausedBefore !== null) return `… ${where} paused before ${run.pausedBefore}`;
    const started = new Set(run.stages.map((entry) => entry.stage)).size;
    return `→ ${where} at ${run.stage} (${started}/${run.plannedStages.length})`;
  }
  return `✓ ${where}${measured}`;
}

/**
 * The account of a failed publication a reader can act on, from the failure message: the command
 * that failed and the tests it names as failed, or the first line of any other refusal, within
 * `PUBLICATION_STAGE_DETAIL_MAX` characters. The whole message stays with the publisher.
 */
export function publicationFailureDetail(message: string): string {
  const lines = message.split('\n').map((line) => line.trim());
  const failed = [
    ...new Set(
      lines
        .filter((line) => line.startsWith('(fail) '))
        .map((line) => line.slice('(fail) '.length).replace(/\s*\[[\d.]+m?s\]$/u, '')),
    ),
  ];
  const first = lines.find((line) => line.length > 0) ?? 'failed without a message';
  const command = /^(.+? exited -?\d+)(?::|$)/u.exec(first)?.[1];
  const text =
    failed.length > 0
      ? `${command ?? 'failed'}: ${failed.length} failed test(s): ${failed.join('; ')}`
      : first;
  return text.length > PUBLICATION_STAGE_DETAIL_MAX
    ? `${text.slice(0, PUBLICATION_STAGE_DETAIL_MAX - 1)}…`
    : text;
}
