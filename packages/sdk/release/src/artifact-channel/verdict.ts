import { type CliBuildManifest, compareCliVersions } from 'stitchkit/cli';
import type { ArtifactChannelAction, ArtifactPublicationVerdict } from './contract.ts';

const MAX_DISPLAYED_CHANGED_PATHS = 10;

/** Deployed artifact version and its Git commit SHA. */
export interface ArtifactVersionSnapshot {
  readonly version: string;
  readonly commit: string;
}

/** Pure inputs to the artifact publication lag gate verdict. */
export interface ArtifactPublicationVerdictInput {
  readonly label: string;
  readonly candidateVersion: string;
  readonly published: Pick<CliBuildManifest, 'version' | 'commit'> | null;
  readonly released: ArtifactVersionSnapshot | null;
  readonly publishMode: 'on-activation' | 'manual';
  readonly manualRecovery: string;
  readonly changedSincePublished?: readonly string[];
  readonly versionFile?: string;
  readonly probeId?: string;
}

/** Pure inputs to the post-activation channel publication action decision. */
export interface ArtifactChannelActionInput {
  readonly sha: string;
  readonly deployedVersion: string;
  readonly published: Pick<CliBuildManifest, 'version' | 'commit'> | null;
  readonly label?: string;
}

/**
 * Evaluate whether a release candidate is safe to proceed against the live artifact
 * channel and currently deployed release. Pure and I/O-free; version ordering uses
 * `compareCliVersions` from `stitchkit/cli`.
 */
export function artifactPublicationVerdict(
  input: ArtifactPublicationVerdictInput,
): ArtifactPublicationVerdict {
  const {
    label,
    candidateVersion,
    published,
    released,
    publishMode,
    manualRecovery,
    changedSincePublished,
    versionFile,
    probeId,
  } = input;

  // Same-commit equivalence: when published already came from the deployed commit,
  // ignore `released` so no spurious drift is reported.
  const effectiveReleased =
    published !== null && released !== null && published.commit === released.commit
      ? null
      : released;

  if (published === null) {
    if (publishMode === 'on-activation') {
      return {
        ok: true,
        message: `${label} channel is empty; candidate ${candidateVersion} will publish after activation`,
      };
    }
    return {
      ok: true,
      message: `${label} channel is empty; candidate carries ${candidateVersion} (publish after deploy: ${manualRecovery})`,
    };
  }

  const order = compareCliVersions(candidateVersion, published.version);
  if (order === undefined) {
    return {
      ok: false,
      message: `${label}: cannot compare candidate version ${candidateVersion} with published version ${published.version}`,
    };
  }

  if (order < 0) {
    return {
      ok: false,
      message: `${label} candidate version ${candidateVersion} is older than published ${published.version} (${published.commit}); version only moves forward`,
    };
  }

  if (effectiveReleased !== null) {
    const unpublished = compareCliVersions(effectiveReleased.version, published.version);
    if (unpublished === undefined) {
      return {
        ok: false,
        message: `${label}: cannot compare deployed version ${effectiveReleased.version} with published version ${published.version}`,
      };
    }

    if (unpublished > 0) {
      const catchesUp = compareCliVersions(candidateVersion, effectiveReleased.version);
      if (catchesUp === undefined) {
        return {
          ok: false,
          message: `${label}: cannot compare candidate version ${candidateVersion} with deployed version ${effectiveReleased.version}`,
        };
      }

      if (publishMode === 'on-activation' && catchesUp >= 0) {
        return {
          ok: true,
          message: `${label} deployed ${effectiveReleased.version} (${effectiveReleased.commit}) is unpublished, but candidate carries ${candidateVersion} and will publish itself after activation`,
        };
      }

      const probeNote = probeId ? ` (probe ${probeId})` : '';
      const why =
        publishMode === 'manual'
          ? 'channel uses manual publication and cannot self-heal on activation'
          : `candidate ${candidateVersion} is older than deployed ${effectiveReleased.version} and cannot self-heal on activation`;
      return {
        ok: false,
        message: `${label} deployed ${effectiveReleased.version} (${effectiveReleased.commit}) is unpublished ahead of published ${published.version} (${published.commit})${probeNote}; ${why}. Recovery: ${manualRecovery}`,
      };
    }
  }

  if (order === 0) {
    if (changedSincePublished && changedSincePublished.length > 0) {
      const shown = changedSincePublished.slice(0, MAX_DISPLAYED_CHANGED_PATHS);
      const overflow =
        changedSincePublished.length > MAX_DISPLAYED_CHANGED_PATHS
          ? ` (+${changedSincePublished.length - MAX_DISPLAYED_CHANGED_PATHS} more)`
          : '';
      const bumpNote = versionFile ? `; bump ${versionFile}` : '';
      return {
        ok: false,
        message: `${label} shipping sources changed since published ${published.version} (${published.commit}) without bumping version: ${shown.join(', ')}${overflow}${bumpNote}`,
      };
    }
    return {
      ok: true,
      message: `${label} ${candidateVersion} matches published ${published.commit}`,
    };
  }

  if (publishMode === 'on-activation') {
    return {
      ok: true,
      message: `${label} advances ${published.version} -> ${candidateVersion} and will publish after activation`,
    };
  }
  return {
    ok: true,
    message: `${label} advances ${published.version} -> ${candidateVersion}; publish after deploy: ${manualRecovery}`,
  };
}

/**
 * Decide whether post-activation publication should publish, treat the channel as
 * already current, or refuse a downgrade. Pure and I/O-free.
 */
export function artifactChannelAction(
  input: ArtifactChannelActionInput,
): ArtifactChannelAction {
  const { sha, deployedVersion, published, label } = input;
  const prefix = label ? `${label}: ` : '';

  if (published === null) {
    return {
      kind: 'publish',
      reason: `${prefix}channel is empty; publishing ${deployedVersion} (${sha})`,
    };
  }

  if (published.commit === sha) {
    return {
      kind: 'current',
      reason: `${prefix}published commit ${sha} already matches deployed release (${published.version})`,
    };
  }

  const order = compareCliVersions(deployedVersion, published.version);
  if (order === undefined) {
    return {
      kind: 'refuse',
      reason: `${prefix}cannot compare deployed version ${deployedVersion} with published version ${published.version}`,
    };
  }

  if (order < 0) {
    return {
      kind: 'refuse',
      reason: `${prefix}deployed version ${deployedVersion} is older than published ${published.version} (${published.commit}); version only moves forward`,
    };
  }

  if (order === 0) {
    return {
      kind: 'current',
      reason: `${prefix}published version ${published.version} (${published.commit}) already matches deployed ${deployedVersion}`,
    };
  }

  return {
    kind: 'publish',
    reason: `${prefix}deployed version ${deployedVersion} advances published ${published.version} (${published.commit})`,
  };
}
