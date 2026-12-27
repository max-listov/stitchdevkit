import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import {
  acceptedRouteDomainPolicy,
  type NodeRouteDomainPolicy,
} from './domain-policy.ts';
import {
  type NginxFragmentDriver,
  restoreDeploymentRoute,
  withNodeRouteReloadLock,
} from './driver.ts';
import { foreignConfigFingerprint } from './fingerprint.ts';
import { readNodeRouteRegistry } from './registry.ts';
import type { DeploymentRouteCheckpoint } from './schema.ts';

/** Retirement can remove only explicitly granted files recorded by this node. */
export async function retireInstalledRoutes(input: {
  identity: ReleaseObservationIdentity;
  stateRoot: string;
  includeRoot: string | null;
  domainPolicies: readonly NodeRouteDomainPolicy[];
  driver: NginxFragmentDriver;
}): Promise<void> {
  const includeRoot = input.includeRoot;
  if (!includeRoot || input.domainPolicies.length === 0) return;
  await withNodeRouteReloadLock(input.stateRoot, async () => {
    const registry = await readNodeRouteRegistry(input.stateRoot);
    const owned = registry.routes.filter(
      (route) =>
        canonicalJson(route.identity) === canonicalJson(input.identity) &&
        acceptedRouteDomainPolicy({ ...input, domains: route.domains }) !== null,
    );
    if (owned.length === 0) return;
    const fingerprint = async () => {
      const effective = await input.driver.effectiveConfig();
      if (effective.status !== 'ok')
        throw new Error('deployment-retire-route-config-unavailable');
      return foreignConfigFingerprint(effective.text, includeRoot).sha256;
    };
    const foreign = await fingerprint();
    const assertForeign = async () => {
      if ((await fingerprint()) !== foreign)
        throw new Error('deployment-retire-route-foreign-changed');
    };
    const root = input.driver.canonicalFile
      ? await input.driver.canonicalFile(includeRoot)
      : path.resolve(includeRoot);
    const checkpoints: DeploymentRouteCheckpoint[] = [];
    for (const file of [...new Set(owned.map((route) => route.file))]) {
      const actual = input.driver.canonicalFile
        ? await input.driver.canonicalFile(file)
        : path.resolve(file);
      if (
        !actual.startsWith(`${root}${path.sep}`) ||
        registry.routes.some((route) => route.file === file && !owned.includes(route))
      )
        throw new Error('deployment-retire-route-ownership-conflict');
      const contents = await input.driver.readFragment(file);
      if (contents === null) continue;
      const hash = sha256Hex(contents);
      if (owned.some((route) => route.file === file && route.sha256 !== hash))
        throw new Error('deployment-retire-route-file-changed');
      checkpoints.push({ file, previousContents: contents, installedSha256: null });
    }
    // All files are checked before the first removal; composed roles share one file.
    try {
      for (const checkpoint of checkpoints) {
        if (
          (await input.driver.readFragment(checkpoint.file)) !==
          checkpoint.previousContents
        )
          throw new Error('deployment-retire-route-file-changed');
        await input.driver.removeFragment(checkpoint.file);
      }
      await assertForeign();
      const verdict = await input.driver.test();
      if (!verdict.ok)
        throw new Error(`deployment-retire-route-refused: ${verdict.message}`);
      await assertForeign();
      await input.driver.reload();
    } catch (cause) {
      for (const checkpoint of checkpoints.toReversed())
        await restoreDeploymentRoute({
          driver: input.driver,
          checkpoint,
          reload: false,
          lock: async (action) => action(),
        });
      await assertForeign();
      const restored = await input.driver.test();
      if (!restored.ok)
        throw new Error(`deployment-retire-route-restore-refused: ${restored.message}`, {
          cause,
        });
      await input.driver.reload();
      throw cause;
    }
  });
}
