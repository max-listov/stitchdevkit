import type { EpochResources } from './node-contract.ts';
import type { EpochSubject } from './subject.ts';

/** Combine observed systemd resources with targets whose resources this layer does not read. */
export function processResources(input: {
  systemd: EpochResources;
  subject: Pick<EpochSubject, 'systemdTargets' | 'unreadTargets'>;
}): EpochResources {
  const rows: EpochResources['rows'] = [...input.systemd.rows];
  const unavailable: EpochResources['unavailable'] = [...input.systemd.unavailable];
  for (const target of input.subject.unreadTargets)
    unavailable.push({ target: target.id, reason: `${target.kind}-resources-not-read` });
  return { rows, unavailable };
}
