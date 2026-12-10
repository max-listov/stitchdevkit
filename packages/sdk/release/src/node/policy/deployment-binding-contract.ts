import path from 'node:path';
import { z } from 'zod';

/** Directory beside the node policy files that holds one binding per deployment. */
export const DEPLOYMENT_BINDINGS_DIRECTORY = 'deployments';

const SlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'must be a lowercase slug')
  .refine((value) => !value.includes('..'), 'must not contain ".."');

/**
 * `deployment-binding/v1`: which node a project's environment is released to, as the release
 * machine knows it. The node is the SSH alias this machine reaches it by; how it reaches it
 * (user, key, hop) stays in this machine's SSH configuration, never here.
 */
export const DeploymentBindingSchema = z.strictObject({
  schema: z.literal('deployment-binding/v1'),
  project: SlugSchema,
  environment: SlugSchema,
  node: z
    .string()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
      'must be an SSH host alias without user or port',
    ),
});
export type DeploymentBinding = z.infer<typeof DeploymentBindingSchema>;

/** Where the binding of `<project>/<environment>` lives under the node policy directory. */
export function deploymentBindingRelativePath(input: {
  project: string;
  environment: string;
}): string {
  return path.join(
    DEPLOYMENT_BINDINGS_DIRECTORY,
    input.project,
    `${input.environment}.json`,
  );
}

/** One line `node-policy` says about a sound binding. */
export function describeDeploymentBinding(binding: DeploymentBinding): string {
  return `${binding.project}/${binding.environment} is released to node ${binding.node}`;
}

/** The command that binds `<project>/<environment>`, as a refusal prints it. */
export function deploymentBindCommand(environment: string): string {
  return `devkit bind ${environment} --node <ssh alias>`;
}
