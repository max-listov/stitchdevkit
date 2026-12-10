import path from 'node:path';
import { DEFAULT_ISSUED_DEPLOYMENT_BASE } from '../../deployment/roots.ts';
import { judgeNodePolicyText } from './judge.ts';
import {
  NODE_PROFILE_FILE,
  type NodeProfile,
  NodeProfileSchema,
} from './node-profile-contract.ts';
import { installNodePolicyFile } from './policy.ts';

/**
 * Where a node keeps environment files when it has said nothing: `<envRoot>/<id>/<env>.env`.
 * A running deployment keeps the file its link already names (`resolveReleaseNodeFacts`), so this
 * places only deployments the node has not run yet.
 */
export const DEFAULT_ENVIRONMENT_ROOT = '/etc';

/**
 * The profile a node that predates `node-profile/v1` already lives by: the base it has issued
 * deployment roots under all along, and the environment root of new deployments. Writing it
 * changes no path of anything the node runs.
 */
export function effectiveNodeProfile(): NodeProfile {
  return NodeProfileSchema.parse({
    schema: 'node-profile/v1',
    appsRoot: DEFAULT_ISSUED_DEPLOYMENT_BASE,
    envRoot: DEFAULT_ENVIRONMENT_ROOT,
  });
}

/**
 * The ready command a node without a profile is told to run: the layout it already uses, judged
 * and written by `node-policy` like any policy file. `devkit update` writes the same profile when
 * it installs a version, but a node that is already current installs nothing, so the refusal
 * cannot send the operator there.
 */
export function nodeProfileWriteCommand(): string {
  return `printf '%s\\n' '${JSON.stringify(effectiveNodeProfile())}' > ${NODE_PROFILE_FILE} && node-policy write --file ${NODE_PROFILE_FILE}`;
}

/**
 * Write `node-profile.json` once, on a node that has none, from what the node already does.
 *
 * This is the one migration the profile has: data written when DevKit is installed or updated,
 * not a second way to read the layout. A node that holds a profile keeps it untouched, whatever it
 * says; the file is judged and written atomically through the node policy like any other.
 */
export async function writeNodeProfileOnce(input: {
  configDir: string;
  historyDir: string;
  now: Date;
}): Promise<string[]> {
  const target = path.join(input.configDir, NODE_PROFILE_FILE);
  if (await Bun.file(target).exists()) return [];
  const text = `${JSON.stringify(effectiveNodeProfile(), null, 2)}\n`;
  const verdict = await judgeNodePolicyText(NODE_PROFILE_FILE, text, '', {});
  if (verdict.verdict === 'refused')
    throw new Error(`node-profile-migration-refused: ${verdict.said}`);
  return installNodePolicyFile(
    { name: NODE_PROFILE_FILE, sourcePath: 'devkit update', text, ...verdict },
    input.configDir,
    input.historyDir,
    input.now,
    'the node layout it already uses',
  );
}
