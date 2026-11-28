import type { BuildCacheOutcome } from '../build-cache.ts';
import type { GateCacheOutcome } from '../gate-cache.ts';
import type { PrepareCacheEvidence } from '../prepare-cache-evidence.ts';
import type { ReleaseInventoryOperation } from '../release-fit.ts';
import type { ReleaseGateEvidence } from '../schema-core.ts';
import type { PrebuiltCandidate } from './prebuilt-candidate.ts';

export type PrepareOperation = { id: string; durationMs: number };

export type ReleaseSourcePreparation =
  /* `coldPrepare`: the install actually executed instead of a cache restore. */
  | {
      mode: 'sources-prepared';
      /** The build a prewarm of this candidate already ran, when this prepare may take it. */
      prebuilt?: PrebuiltCandidate;
      gateEvidence: ReleaseGateEvidence;
      coldPrepare: boolean;
      prepareCache: PrepareCacheEvidence | null;
      gateCaches: GateCacheOutcome[];
      buildInputFingerprints: Record<string, string>;
      buildCaches: BuildCacheOutcome[];
      gateCreatedReusedOutputs: GateCreatedOutputEvidence[];
      releaseInventoryOperation: ReleaseInventoryOperation | null;
      operations: readonly PrepareOperation[];
    }
  | {
      mode: 'already-prepared';
      gateEvidence: ReleaseGateEvidence;
      coldPrepare: boolean;
      prepareCache: PrepareCacheEvidence | null;
      gateCaches: GateCacheOutcome[];
      buildInputFingerprints: Record<string, string>;
      buildCaches: BuildCacheOutcome[];
      gateCreatedReusedOutputs: GateCreatedOutputEvidence[];
      releaseInventoryOperation: ReleaseInventoryOperation | null;
      operations: readonly PrepareOperation[];
    }
  | {
      mode: 'sources-prewarmed';
      gateEvidence: null;
      coldPrepare: boolean;
      prepareCache: PrepareCacheEvidence | null;
      gateCaches: GateCacheOutcome[];
      buildInputFingerprints: Record<string, string>;
      buildCaches: BuildCacheOutcome[];
      gateCreatedReusedOutputs: GateCreatedOutputEvidence[];
      releaseInventoryOperation: ReleaseInventoryOperation | null;
      operations: readonly PrepareOperation[];
    };

export interface GateCreatedOutputEvidence {
  output: string;
  dev: number;
  ino: number;
  mode: number;
  size: number;
  mtimeMs: number;
}

export interface PrepareSourcesInput {
  gates: 'run' | 'defer';
  /**
   * With deferred gates: also build the candidate, when the plan leaves this node no gate to run
   * before its builds. The outputs stay unsealed until a prepare with gate evidence takes them.
   */
  build?: boolean;
  runtimeBoundary?: {
    migrationFingerprint: string | null;
    databaseTransition: unknown;
    requirements: unknown;
  };
  /** Progress lineage (or explicit opt-out) forwarded to candidate gate runs. */
  gateProgressEnvironment?: Readonly<Record<string, string>>;
}
export type MeasurePreparation = <T>(id: string, action: () => Promise<T>) => Promise<T>;
