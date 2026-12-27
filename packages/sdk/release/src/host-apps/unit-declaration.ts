import { DEVKIT_REPOSITORY } from '../../../src/devkit-repository.ts';
import { NODE_UPDATE_LAUNCHD_LABEL } from '../node/update/scheduler-policy.ts';
import {
  type NodeUnitDeclaration,
  removeNodeUnitDeclaration,
  writeNodeUnitDeclaration,
} from '../runtime/target/unit-declarations.ts';
import { RUNTIME_OWNER_LAUNCHD_LABEL } from './launchd.ts';

/*
 * The product this installer belongs to, as `.passport.json` names it. Not read from
 * there: the passport describes the source checkout and is not part of what a node
 * installs.
 */
const DEVKIT_PROJECT_ID = 'stitchdevkit';

/** The publication observer's systemd template, one instance per observer. */
export const PUBLICATION_CANDIDATE_TEMPLATE =
  'stitchdevkit-publication-candidate@.service';

/**
 * The units this installer just put on the node, declared as this repository's own.
 *
 * The node surface is a product like any other, and until now it was the one that
 * never said so: its reconcile, update and resident read units were listed beside
 * the operating system's as `unknown`. Only what this install actually wrote is
 * declared — a node without the systemd mode has no reconcile unit to claim — and an
 * install that wrote none withdraws the declaration rather than leaving a stale one.
 */
export async function declareInstalledNodeUnits(input: {
  stateRoot: string;
  environment: string;
  platform: NodeJS.Platform;
  uid: number;
  bootUnit: string | null;
  updateUnit?: string | null;
  updateTimer: string | null;
  readServiceUnit: string | null;
  /** The observer template's unit file, when its operator placed one on this node. */
  publicationCandidateTemplate?: string | null;
}): Promise<{ status: 'declared'; units: number } | { status: 'withdrawn' }> {
  const units: NodeUnitDeclaration['units'] = [];
  if (input.platform === 'darwin') {
    if (input.updateUnit)
      units.push({
        target: {
          kind: 'launchd',
          domain: 'gui',
          osUid: input.uid,
          label: NODE_UPDATE_LAUNCHD_LABEL,
        },
        role: 'surface-update',
      });
    if (input.readServiceUnit)
      units.push({
        target: {
          kind: 'launchd',
          domain: 'gui',
          osUid: input.uid,
          label: RUNTIME_OWNER_LAUNCHD_LABEL,
        },
        role: 'runtime-owner',
      });
  } else {
    const systemd = (unit: string, role: string) =>
      units.push({
        target: { kind: 'systemd', domain: 'system', osUid: null, unit },
        role,
      });
    if (input.bootUnit) systemd('stitchdevkit-apps-reconcile.service', 'apps-reconcile');
    if (input.updateTimer) systemd('stitchdevkit-apps-update.service', 'surface-update');
    if (input.readServiceUnit) systemd('stitchdevkit-node-read.service', 'resident-read');
    if (input.publicationCandidateTemplate)
      systemd(PUBLICATION_CANDIDATE_TEMPLATE, 'publication-candidate');
  }
  if (units.length === 0) {
    await removeNodeUnitDeclaration(input.stateRoot, DEVKIT_REPOSITORY);
    return { status: 'withdrawn' };
  }
  await writeNodeUnitDeclaration(input.stateRoot, {
    schema: 'node-unit-declaration/v1',
    repositoryId: DEVKIT_REPOSITORY,
    identity: {
      schemaVersion: 1,
      projectId: DEVKIT_PROJECT_ID,
      deploymentId: 'node-surface',
      environment: input.environment,
    },
    units,
  });
  return { status: 'declared', units: units.length };
}
