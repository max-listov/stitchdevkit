import path from 'node:path';
import { withRunScratch } from '../../../../src/run-scratch.ts';
import type { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import {
  applyTrafficSwitchNode,
  formatTrafficSwitchOutcome,
  type TrafficSwitchAsset,
} from '../../traffic-switch/node-install.ts';
import { trafficSwitchNodeLayout } from '../../traffic-switch/node-layout.ts';
import { assessTrafficSwitchDrift } from '../../traffic-switch/node-reconcile.ts';
import { TrafficSwitchInstallRefusal } from '../../traffic-switch/node-systemctl.ts';
import type { NodeUpdateRequest, NodeUpdateResult, NodeUpdateStage } from './contract.ts';
import { readNodeSurfaceHold } from './hold.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import {
  type GithubReleasesNodeUpdateSource,
  materializeGithubReleaseTrafficSwitch,
  type VerifiedGithubReleaseHead,
} from './source-github-releases.ts';
import {
  buildNodeUpdateResult,
  type NodeUpdateRunState,
  type NodeUpdateTrafficSwitchHooks,
  type NodeUpdateWhere,
  trackNodeUpdateScratch,
} from './update-lifecycle.ts';

/**
 * When the node already runs the latest signed DevKit release, bring the traffic switch into line
 * with its declaration without reinstalling the DevKit archive. Returns `null` when the switch is
 * already current or does not apply to this platform or target root.
 */
export async function reconcileCurrentTrafficSwitch(input: {
  source: GithubReleasesNodeUpdateSource;
  head: VerifiedGithubReleaseHead;
  request: NodeUpdateRequest;
  installedVersion: string;
  state: NodeUpdateRunState;
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  where: NodeUpdateWhere;
  hooks?: NodeUpdateTrafficSwitchHooks;
  emit: (value: NodeUpdateStage, state: 'started' | 'completed', bytes?: number) => void;
  signal: AbortSignal;
}): Promise<NodeUpdateResult | null> {
  const {
    source,
    head,
    request,
    installedVersion,
    state,
    paths,
    where,
    hooks,
    emit,
    signal,
  } = input;
  const layout =
    where.platform === 'linux'
      ? (hooks?.layout ??
        (where.targetRoot === '/'
          ? trafficSwitchNodeLayout({ targetRoot: where.targetRoot })
          : null))
      : null;
  if (layout === null) return null;
  const drift = await assessTrafficSwitchDrift({
    layout,
    expectedSha256: head.trafficSwitch?.sha256 ?? null,
    ...(hooks?.socketState ? { socketState: hooks.socketState } : {}),
    signal,
  });
  if (drift.status === 'current') return null;
  if (request.mode === 'check') {
    const missingAssetNote =
      drift.needsAsset && head.trafficSwitch === undefined
        ? '; release carries no switch asset for this machine'
        : '';
    return buildNodeUpdateResult(
      state,
      'available',
      `${installedVersion} traffic switch: ${drift.detail}${missingAssetNote}`,
      'verified',
    );
  }
  const beforeDownloadHold = await readNodeSurfaceHold(paths.stateRoot);
  if (beforeDownloadHold !== null) {
    return buildNodeUpdateResult(
      state,
      'held',
      `held since ${beforeDownloadHold.heldAt}: ${beforeDownloadHold.reason}`,
    );
  }
  let unregisterScratch: (() => void) | undefined;
  try {
    return await withRunScratch(
      { prefix: 'devkit-switch-update', handleSignals: false, signal },
      async (scratch) => {
        unregisterScratch = trackNodeUpdateScratch(state, scratch);
        let asset: TrafficSwitchAsset | null = null;
        if (drift.needsAsset && head.trafficSwitch !== undefined) {
          emit('materialize', 'started');
          const materialized = await materializeGithubReleaseTrafficSwitch({
            source,
            head,
            destination: path.join(scratch.root, 'suite'),
            signal,
          });
          if (!state.abandoned && materialized !== null) {
            state.transferredBytes += materialized.bytes;
          }
          emit('materialize', 'completed', materialized?.bytes ?? 0);
          asset = materialized?.asset ?? null;
        }
        signal.throwIfAborted();
        const latestHold = await readNodeSurfaceHold(paths.stateRoot);
        if (latestHold !== null) throw new NodeUpdateRefusal('held-before-switch');
        emit('install', 'started');
        let outcome: Awaited<ReturnType<typeof applyTrafficSwitchNode>>;
        try {
          outcome = await (hooks?.apply ?? applyTrafficSwitchNode)({ layout, asset });
        } catch (error) {
          if (error instanceof TrafficSwitchInstallRefusal) {
            throw new NodeUpdateRefusal('traffic-switch-failed', {
              qualifier: error.code,
              cause: error,
            });
          }
          throw error;
        } finally {
          emit('install', 'completed');
        }
        const changed =
          outcome.action === 'installed' ||
          outcome.action === 'updated' ||
          outcome.action === 'removed' ||
          drift.reason === 'socket-inactive';
        return buildNodeUpdateResult(
          state,
          changed ? 'updated' : 'current',
          `${formatTrafficSwitchOutcome(outcome)} (${drift.detail})`,
          'verified',
        );
      },
    );
  } finally {
    unregisterScratch?.();
  }
}
