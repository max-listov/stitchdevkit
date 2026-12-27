import { sha256Hex } from '../../../../src/canonical-json.ts';
import type { NodeRouteDomainPolicy } from '../../node/route/domain-policy.ts';
import type { NginxFragmentDriver } from '../../node/route/driver.ts';
import type { DeploymentRouteOutcome } from '../../node/route/plan.ts';
import {
  type PredecessorServing,
  predecessorLosses,
  readHandWrittenVhost,
} from '../../node/route/predecessor-parity.ts';

/** Whether the vhost a takeover was reviewed by still holds those bytes. */
async function holdsReviewedBytes(
  driver: NginxFragmentDriver,
  takeover: { file: string; sha256: string },
): Promise<boolean> {
  const file = driver.canonicalFile
    ? await driver.canonicalFile(takeover.file)
    : takeover.file;
  const bytes = await driver.readFragment(file);
  return bytes !== null && sha256Hex(bytes) === takeover.sha256;
}

/**
 * The refusal of a route of files that would take a hand-written vhost over and drop what it did,
 * or null when it keeps everything.
 *
 * The same reading `first-host` prints, refused before a byte changes. Only the vhost that still
 * holds its reviewed bytes is read so; one changed since is refused by the install for that cause.
 */
export async function takeoverParityRefusal(input: {
  driver: NginxFragmentDriver;
  takeover: { file: string; sha256: string };
  effectiveText: string;
  domains: readonly string[];
  serving: PredecessorServing;
  grant: NodeRouteDomainPolicy | null;
  routeLogging: boolean;
  nodeSecuritySnippetFile: string | null;
  bindAddress: string | null;
}): Promise<DeploymentRouteOutcome | null> {
  if (!(await holdsReviewedBytes(input.driver, input.takeover))) return null;
  const losses = predecessorLosses({
    reading: await readHandWrittenVhost({
      file: input.takeover.file,
      effectiveText: input.effectiveText,
      domains: input.domains,
      serving: input.serving,
      nodeSecuritySnippetFile: input.nodeSecuritySnippetFile,
    }),
    grant: input.grant,
    routeLogging: input.routeLogging,
    bindAddress: input.bindAddress,
  });
  if (losses.length === 0) return null;
  return {
    status: 'refused',
    reason: 'predecessor-parity-lost',
    detail: `${input.takeover.file} does what the node's fragment would not: ${losses.join('; ')}. Run first-host for the entry that keeps it`,
    changed: [],
  };
}
