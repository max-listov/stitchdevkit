import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { NodeDirectoryCapabilitySchema } from '../contract/node-directories.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  DeploymentDirectoriesReadSchema,
  readThisNodeDeploymentDirectories,
} from '../deployment/deployment-directories.ts';
import {
  DeploymentFactsReadSchema,
  readThisNodeDeploymentFacts,
  recordThisNodeDeploymentEnvironment,
} from '../deployment/node-facts.ts';
import { refusedByNode } from './node-refusal.ts';

/**
 * Node-local deployment facts and environment layout commands invoked on every release and
 * pre-deploy check over SSH. Kept in a lightweight module so `apps deployment-facts` runs
 * without loading host-apps runtime drivers, console views, or traffic-switch modules.
 */
export function appsDeploymentFactsCommands() {
  return [
    defineCliCommand({
      name: 'deployment-facts',
      description:
        'Answer what only this node knows of a deployment: its roots and its environment file.',
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }).extend({
        environmentLink: z.string().min(1).default('.env'),
      }),
      output: DeploymentFactsReadSchema,
      handler: async ({ input }) => {
        const { environmentLink, ...declared } = input;
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          ...declared,
        });
        try {
          return await readThisNodeDeploymentFacts({ identity, environmentLink });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
    defineCliCommand({
      name: 'deployment-directories',
      description:
        'Answer the directories this node grants a deployment, with owner and mode, and the accounts its units run as.',
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }).extend({
        capabilities: z.string().default(''),
        accounts: z.string().default(''),
      }),
      output: DeploymentDirectoriesReadSchema,
      handler: async ({ input }) => {
        const capabilities = listOf(input.capabilities).map((capability) =>
          NodeDirectoryCapabilitySchema.parse(capability),
        );
        const accounts = listOf(input.accounts).map((account) => {
          const [user = '', group = user] = account.split(':');
          return { user, group };
        });
        try {
          return await readThisNodeDeploymentDirectories({ capabilities, accounts });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
    defineCliCommand({
      name: 'deployment-layout',
      description:
        'Record the environment file a running deployment uses where its layout names none, and answer its facts.',
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }).extend({
        environmentFile: z.string().min(1),
      }),
      output: DeploymentFactsReadSchema,
      handler: async ({ input }) => {
        const { environmentFile, ...declared } = input;
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          ...declared,
        });
        try {
          return await recordThisNodeDeploymentEnvironment({ identity, environmentFile });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
  ];
}

function listOf(text: string): string[] {
  return text
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}
