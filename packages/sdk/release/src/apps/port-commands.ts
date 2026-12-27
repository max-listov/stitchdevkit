import { readFile } from 'node:fs/promises';
import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { declareExternalOccupant } from '../deployment/external-occupant-declaration.ts';
import {
  ExternalOccupantTransitionOutcomeSchema,
  transitionExternalOccupant,
} from '../deployment/external-occupant-transition.ts';
import {
  ExternalOccupantSchema,
  ExternalOccupantTransitionRequestSchema,
} from '../deployment/reservation-contract.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { readNginxEffectiveConfig } from '../node/nginx/nginx-effective-config.ts';
import {
  describeNodePortMap,
  NodePortMapSchema,
  readNodePortMap,
} from '../node/port-map.ts';
import {
  describeNodePortReconcile,
  NodePortReconcileSchema,
  reconcileNodePorts,
} from '../node/port-reconcile.ts';

const ExternalOccupantOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('declared'),
    occupant: ExternalOccupantSchema,
    changed: z.boolean(),
  }),
  z.strictObject({
    status: z.literal('refused'),
    reason: z.enum(['port-held-by-deployment', 'port-held-by-another-occupant']),
    detail: z.string(),
  }),
]);

const OccupyInputSchema = z.strictObject({
  name: ExternalOccupantSchema.shape.name,
  port: z.coerce.number().pipe(ExternalOccupantSchema.shape.port),
  reason: ExternalOccupantSchema.shape.reason,
  permanence: ExternalOccupantSchema.shape.permanence,
});

/**
 * The node's ports: which deployment holds which, what outside the suite holds the rest, and
 * which deployments declare they listen on none.
 *
 * `occupy` records a listener the suite does not run — a database, the router, an application
 * still started by hand — so the node never issues its port to a deployment. Declaring is not
 * claiming: the port is already taken, and a port a deployment holds is refused by name.
 */
/** The configuration nginx serves, or null on a node without it or one that cannot be read. */
async function effectiveNginxText(): Promise<string | null> {
  if (Bun.which('nginx') === null) return null;
  const effective = await readNginxEffectiveConfig();
  return effective.status === 'ok' ? effective.text : null;
}

export function appsPortCommands(
  input: {
    stateRoot?: () => Promise<string>;
    effectiveNginx?: () => Promise<string | null>;
  } = {},
) {
  const stateRoot =
    input.stateRoot ?? (async () => (await readHostAppsProfile({})).stateRoot);
  const effectiveNginx = input.effectiveNginx ?? effectiveNginxText;
  return [
    defineCliCommand({
      name: 'occupant-transition',
      description:
        'Retire a stopped external listener or transfer the same application to an exact deployment owner.',
      input: z.strictObject({
        request: absolutePath('request must be an absolute JSON file'),
        permanent: z
          .boolean()
          .default(false)
          .describe('Retire a permanent record too: its service is gone for good.'),
      }),
      output: ExternalOccupantTransitionOutcomeSchema,
      handler: async ({ input }) =>
        transitionExternalOccupant({
          stateRoot: await stateRoot(),
          request: ExternalOccupantTransitionRequestSchema.parse(
            JSON.parse(await readFile(input.request, 'utf8')),
          ),
          permanent: input.permanent,
        }),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : result.status === 'refused'
            ? `refused: ${result.reason} — ${result.detail}\n`
            : `${result.receipt.request.expected.name}:${result.receipt.request.expected.port} · ${result.receipt.request.action.kind} · ${result.changed ? 'completed' : 'unchanged'}\n`,
      exitCode: (result) => (result.status === 'completed' ? 0 : 1),
    }),
    defineCliCommand({
      name: 'ports',
      description:
        'Show the ports this node issued, the ones held outside the suite and the free range.',
      input: z.strictObject({}),
      output: NodePortMapSchema,
      handler: async () => readNodePortMap({ stateRoot: await stateRoot() }),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : `${describeNodePortMap(result)}\n`,
    }),
    defineCliCommand({
      name: 'ports-reconcile',
      description:
        "Before a rollout, read only: each site's passport port, the node's registry, its route and nginx, and what the next release does with the port, discrepancies marked.",
      input: z.strictObject({
        projects: z.array(z.string().min(1)).default([]),
      }),
      output: NodePortReconcileSchema,
      handler: async ({ input: { projects } }) =>
        reconcileNodePorts({
          stateRoot: await stateRoot(),
          projects,
          nginxText: await effectiveNginx(),
        }),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : `${describeNodePortReconcile(result)}\n`,
    }),
    defineCliCommand({
      name: 'occupy',
      description: 'Record a port held outside the suite, so the node never issues it.',
      input: OccupyInputSchema,
      output: ExternalOccupantOutcomeSchema,
      handler: async ({ input: occupant }) =>
        declareExternalOccupant({ stateRoot: await stateRoot(), occupant }),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : result.status === 'declared'
            ? `${result.occupant.port} ${result.occupant.name} · ${result.occupant.permanence}${result.changed ? '' : ' · unchanged'}\n`
            : `refused: ${result.reason} — ${result.detail}\n`,
      exitCode: (result) => (result.status === 'declared' ? 0 : 1),
    }),
  ];
}
