import { gateAttestationNotice } from './gate-attestation-state.ts';
import { formatMechanicalMigrations } from './mechanical-migrations.ts';
import { vocabularyDeclarationNotice } from './passport-migration-record.ts';
import type {
  ConsumerUpdateApplyOutcome,
  ConsumerUpdateResult,
  StaleReference,
} from './schemas.ts';

export function formatConsumerUpdateOutcome(outcome: ConsumerUpdateApplyOutcome): string {
  if (outcome.mode !== 'adoption-required') {
    return formatConsumerUpdateSummary(outcome);
  }
  return [
    `Consumer adoption required: ${outcome.requirement}`,
    `Define the consumer-owned declaration at ${outcome.path}.`,
    `See ${outcome.nextAction.documentation}.`,
    'No consumer files were changed.',
  ].join('\n');
}

/** Human-readable account of one update, shared by every entry point. */
export function formatConsumerUpdateSummary(result: ConsumerUpdateResult): string {
  const lines: string[] = [
    `${result.mode === 'applied' ? '✓ updated' : 'dry-run'} StitchDevKit ${
      result.previous.versions.join(', ') || 'unknown'
    } → ${result.next.version}`,
    `${result.changed.packageFiles.length} package file(s), ${result.changed.lockfiles.length} lockfile(s), ${result.changed.artifacts.length} artifact file(s)`,
    `Verification invalidated: ${result.verification.reason}`,
  ];
  if (result.alignment.findings.length > 0) {
    lines.push(
      result.alignment.applied
        ? `${result.alignment.findings.length} manifest value(s) aligned with what the suite installs:`
        : `${result.alignment.findings.length} manifest value(s) differ from what the suite installs (run with --align to rewrite them):`,
    );
    for (const finding of result.alignment.findings)
      lines.push(
        `  ${finding.file} ${finding.at}: ${finding.current} → ${finding.required}${finding.kind === 'override' ? ' (override removed)' : ''}`,
      );
  }
  if (result.passport)
    lines.push(
      result.passport.applied
        ? `${result.passport.file}: ${result.passport.removed.join(', ')} removed, which the suite refuses (${result.passport.note})`
        : `${result.passport.file} declares ${result.passport.removed.join(', ')}, which the suite refuses (run with --align to remove it)`,
    );
  if (result.vocabulary) lines.push(vocabularyDeclarationNotice(result.vocabulary));
  if (result.staleReferences.length > 0) {
    /*
     * Grouped by kind because the two are edited in different places: names sit
     * in config and path lists, digests inside evidence tests. Reading that
     * split off the value format would be guesswork.
     */
    lines.push(`${result.staleReferences.length} consumer pin(s) went stale:`);
    const kinds: Array<StaleReference['kind']> = ['name', 'digest'];
    for (const kind of kinds) {
      const group = result.staleReferences.filter((reference) => reference.kind === kind);
      if (group.length === 0) continue;
      lines.push(
        `  ${group.length} stale ${kind === 'name' ? 'artifact or package name(s)' : 'pinned digest(s)'}:`,
      );
      for (const reference of group) {
        lines.push(
          `    ${reference.file}:${reference.line} → ${reference.name}${
            reference.replacement
              ? `, replace with ${reference.replacement}${reference.kind === 'digest' ? ' (from the verified suite manifest)' : ''}`
              : ''
          }`,
        );
      }
    }
    lines.push(
      "Update these, then run the verification; the updater does not edit them, because a pinned digest is the owner's own approval of the suite. The policy is already materialised and the verification waits for the pins. Nothing is remembered: once the pins are edited there is no second update to run.",
    );
  }
  if (result.historicalReferences.length > 0) {
    lines.push(
      `${result.historicalReferences.length} historical reference(s) preserved; no replacement required:`,
    );
    for (const reference of result.historicalReferences)
      lines.push(
        `  ${reference.file}:${reference.line} → ${reference.name} (${reference.purpose})`,
      );
  }
  if (result.digestScan === 'skipped-no-prior-suite') {
    lines.push(
      'Pinned digests were not scanned: the replaced suite is no longer on disk, so an empty digest result here does not mean there are none.',
    );
  }
  const attestation = gateAttestationNotice(result.gateAttestation);
  if (attestation !== null) lines.push(attestation);
  lines.push(...formatMechanicalMigrations(result.appliedMigrations));
  lines.push(`Next: ${result.verification.nextCommands.join(' && ')}`);
  return lines.join('\n');
}
