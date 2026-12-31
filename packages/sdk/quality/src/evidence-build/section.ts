import type { DocumentVocabulary } from '../document-vocabulary.ts';
import {
  EVIDENCE_MANIFEST,
  type EvidenceManifest,
  evidenceMediaOf,
} from '../evidence/schema.ts';

/**
 * The `## Evidence` section of a task, for a reader without a viewer of evidence: the last round, with every item and
 * its shots. The words «before» and «after» are those of the repository.
 */
export function evidenceSection(
  manifest: EvidenceManifest,
  folder: string,
  vocabulary: DocumentVocabulary,
): string {
  const round = manifest.rounds.at(-1);
  if (round === undefined) return '';
  const { before, after } = vocabulary.researchItem;
  const stateOf = { before: before[0], after: after[0] };
  const facts = [
    round.id,
    round.capturedAt,
    round.environment,
    round.source?.commit?.slice(0, 8),
  ];
  const lines = [
    '## Evidence',
    '',
    `[\`${EVIDENCE_MANIFEST}\`](${folder}/${EVIDENCE_MANIFEST}) · ${facts.filter(Boolean).join(' · ')}`,
  ];
  for (const { name, proves = [], shots } of round.items) {
    lines.push('', `**${name}**`);
    if (proves.length > 0) lines.push('', ...proves.map((words) => `> ${words}`));
    for (const { caption, file, state } of shots) {
      const label = [state && stateOf[state], caption].filter(Boolean).join(' · ');
      const address = `${folder}/${encodeURI(file)}`;
      lines.push(
        '',
        evidenceMediaOf(file)?.media === 'image'
          ? `![${label || name}](${address})`
          : `[${label || file}](${address})`,
      );
    }
  }
  return lines.join('\n');
}
