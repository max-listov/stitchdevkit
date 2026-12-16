import {
  deliverDevkitTrial,
  restoreDevkitTrial,
} from '../../packages/sdk/src/consumer-trial/devkit.ts';
import {
  type ActiveVerifyGuardOptions,
  assertNoActiveVerifyForConsumer,
} from './active-run-guard.ts';
import type { PackedDevBuild } from './pack.ts';

/** Temporarily install a tree dev tarball into a consumer checkout with reversible backup. */
export function deliverDevBuildToConsumer(input: {
  consumerRoot: string;
  build: PackedDevBuild;
  confirm: boolean;
  activeVerifyGuard?: ActiveVerifyGuardOptions;
}) {
  return deliverDevkitTrial({
    consumerRoot: input.consumerRoot,
    build: input.build,
    confirm: input.confirm,
    guard: (root) => assertNoActiveVerifyForConsumer(root, input.activeVerifyGuard),
  });
}

/** Restore a consumer checkout back to its pre-dev `package.json`, `bun.lock` and `node_modules`. */
export function restoreConsumerDevBuild(input: {
  consumerRoot: string;
  confirm: boolean;
  activeVerifyGuard?: ActiveVerifyGuardOptions;
}) {
  return restoreDevkitTrial({
    consumerRoot: input.consumerRoot,
    confirm: input.confirm,
    guard: (root) => assertNoActiveVerifyForConsumer(root, input.activeVerifyGuard),
  });
}
