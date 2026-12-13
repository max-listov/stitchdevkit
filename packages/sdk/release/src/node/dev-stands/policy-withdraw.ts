import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { readTextOrNull, statOrNull } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import {
  archivePreviousPolicy,
  NODE_POLICY_HISTORY_DIRECTORY,
} from '../policy/policy.ts';
import { withNodeStateLock } from '../state-lock.ts';
import { NODE_DEV_STANDS_POLICY_FILE, NodeDevStandsPolicySchema } from './contract.ts';
import { scanDevStandUnitRoles } from './unit-roles.ts';

function serviceName(unit: string): string {
  return unit.endsWith('.service') || unit.endsWith('.timer') ? unit : `${unit}.service`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a declared stand is gone once `removedUnits` are: every unit its roles name was removed,
 * or, for a stand that leaves its roles to its installed units, one of them was removed and none is
 * left in the unit directory.
 */
function standIsGone(input: {
  readonly stand: Record<string, unknown>;
  readonly removedUnits: ReadonlySet<string>;
  readonly removedStandIds: ReadonlySet<string>;
  readonly remainingStandIds: ReadonlySet<string>;
}): boolean {
  const id = input.stand.id;
  if (typeof id !== 'string') return false;
  const roles = input.stand.roles;
  if (roles === undefined) {
    return input.removedStandIds.has(id) && !input.remainingStandIds.has(id);
  }
  if (!Array.isArray(roles) || roles.length === 0) return false;
  return roles.every(
    (role) =>
      isRecord(role) &&
      typeof role.unit === 'string' &&
      input.removedUnits.has(serviceName(role.unit)),
  );
}

/**
 * The units the node's declaration of its stands names by role. A unit it names whose file is gone
 * is a stand left `missing`, and removing it is withdrawing the declaration.
 */
export async function declaredDevStandUnits(
  policyDir: string,
): Promise<ReadonlySet<string>> {
  const text = await readTextOrNull(path.join(policyDir, NODE_DEV_STANDS_POLICY_FILE));
  const document = text === null ? null : parseJsonOrNull(text);
  const units = new Set<string>();
  if (!isRecord(document) || !Array.isArray(document.stands)) return units;
  for (const stand of document.stands) {
    if (!isRecord(stand) || !Array.isArray(stand.roles)) continue;
    for (const role of stand.roles) {
      if (isRecord(role) && typeof role.unit === 'string')
        units.add(serviceName(role.unit));
    }
  }
  return units;
}

/**
 * Take out of the node's declaration of its stands (`dev-stands.json`) every stand the removal of
 * `removedUnits` leaves without a unit, and those units from its list of permanent services. A
 * stand left declared after its units are gone is read as `missing` for as long as nobody edits
 * the file by hand; removing a stand is removing its declaration.
 *
 * The file is rewritten from what it holds, so every field the operator wrote stays as written; the
 * replaced revision is archived under the node's policy history, and the write is atomic under the
 * node state lock. An absent file has nothing to withdraw; a malformed one is left alone and said.
 */
export async function withdrawRemovedDevStands(input: {
  readonly policyDir: string;
  readonly stateRoot: string;
  readonly systemdUnitDir: string;
  readonly removedUnits: ReadonlySet<string>;
  /** The stands the removed units' ownership sections named. */
  readonly removedStandIds: ReadonlySet<string>;
  readonly now?: () => Date;
}): Promise<{ readonly withdrawn: readonly string[] }> {
  const target = path.join(input.policyDir, NODE_DEV_STANDS_POLICY_FILE);
  const update = async (): Promise<{ readonly withdrawn: readonly string[] }> => {
    const text = await readTextOrNull(target);
    if (text === null) return { withdrawn: [] };
    const document = parseJsonOrNull(text);
    if (!isRecord(document) || !Array.isArray(document.stands)) {
      throw new Error(
        `${target} is not a node-dev-stands-policy/v1 document; nothing withdrawn`,
      );
    }
    const remaining = await scanDevStandUnitRoles(input.systemdUnitDir);
    const remainingStandIds = new Set(remaining.map((entry) => entry.standId));
    const removedUnits = new Set([...input.removedUnits].map(serviceName));
    const withdrawn: string[] = [];
    const stands = document.stands.filter((stand) => {
      if (
        isRecord(stand) &&
        standIsGone({
          stand,
          removedUnits,
          removedStandIds: input.removedStandIds,
          remainingStandIds,
        })
      ) {
        withdrawn.push(String(stand.id));
        return false;
      }
      return true;
    });
    const permanent = isRecord(document.permanentServices)
      ? document.permanentServices
      : null;
    const permanentUnits = Array.isArray(permanent?.units) ? permanent.units : null;
    const keptPermanentUnits = permanentUnits?.filter(
      (unit) => typeof unit !== 'string' || !removedUnits.has(serviceName(unit)),
    );
    const permanentChanged =
      permanentUnits !== null && keptPermanentUnits?.length !== permanentUnits.length;
    if (withdrawn.length === 0 && !permanentChanged) return { withdrawn };
    const next = {
      ...document,
      ...(permanent && permanentChanged
        ? { permanentServices: { ...permanent, units: keptPermanentUnits } }
        : {}),
      stands,
    };
    NodeDevStandsPolicySchema.parse(next);
    await archivePreviousPolicy(
      path.join(input.stateRoot, NODE_POLICY_HISTORY_DIRECTORY),
      NODE_DEV_STANDS_POLICY_FILE,
      text,
      (input.now ?? (() => new Date()))(),
    );
    await writeFileAtomic(target, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o644 });
    return { withdrawn };
  };
  if ((await statOrNull(input.stateRoot))?.isDirectory()) {
    return withNodeStateLock(
      { stateRoot: input.stateRoot, name: 'dev-stands-policy' },
      update,
    );
  }
  return update();
}
