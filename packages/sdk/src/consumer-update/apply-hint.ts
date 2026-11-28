import path from 'node:path';

/**
 * What the standalone updater says when asked to apply: an apply belongs to the installed owning
 * command, which needs the issuer's Wire node id. The updater cannot see Wire, so it names the host
 * the machine takes its releases from and leaves the choice of node to `stitchwire nodes`.
 */
export function consumerUpdateApplyHint(input: {
  consumerRoot: string;
  originHost: string | null;
}): string {
  const origin =
    input.originHost === null
      ? ''
      : `; this machine takes its releases from "${input.originHost}", so the node of that host`;
  return `Consumer update apply requires the installed owning launcher. Run: devkit consumer-update ${JSON.stringify(path.resolve(input.consumerRoot))} --issuer <wire-node-id> --json (the issuer's Wire node id as \`stitchwire nodes\` lists it, not a DevKit node name${origin})`;
}
