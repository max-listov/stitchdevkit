import type { ReleaseActor } from '../../../../src/release-actor.ts';
import type { AppsControlRecord } from '../../apps-control/contract.ts';
import { appsControlJournal } from '../../apps-control/journal.ts';
import type { AppsSectionDataWriter } from './section-contracts.ts';

type AppLastControl = NonNullable<AppsSectionDataWriter['items'][number]['lastControl']>;

/** Who, in words, as a release names its actor; null when nobody could be named. */
function actorWords(actor: ReleaseActor): string | null {
  switch (actor.kind) {
    case 'human':
      return actor.name;
    case 'agent':
      return [actor.harness, actor.model, actor.address].filter(Boolean).join(' · ');
    case 'ci':
      return [actor.provider, actor.actor].filter(Boolean).join(' · ');
    default:
      return null;
  }
}

function lastControlOf(record: AppsControlRecord): AppLastControl {
  return {
    at: record.at,
    action: record.action,
    surface: record.surface,
    outcome: record.outcome ?? 'failed',
    actorKind: record.actor.kind,
    actor: actorWords(record.actor)?.slice(0, 256) || null,
    caller: record.caller,
    detail: record.detail?.slice(0, 512) || null,
  };
}

/**
 * The last finished control request of each application, from the node's control journal: by unit
 * for what a stand, a quick run or a console names by its units, by selector for a catalog
 * deployment, which `devkit apps restart` names by its selector.
 */
export async function readAppsLastControl(stateRoot: string): Promise<{
  byUnit: ReadonlyMap<string, AppLastControl>;
  bySelector: ReadonlyMap<string, AppLastControl>;
}> {
  const byUnit = new Map<string, AppLastControl>();
  const bySelector = new Map<string, AppLastControl>();
  const read = await appsControlJournal(stateRoot).read();
  if (read.status !== 'ok') return { byUnit, bySelector };
  for (const record of read.records) {
    if (record.phase !== 'finished') continue;
    const last = lastControlOf(record);
    for (const unit of record.target.units) byUnit.set(unit, last);
    if (record.target.kind === 'deployment') bySelector.set(record.target.id, last);
  }
  return { byUnit, bySelector };
}
