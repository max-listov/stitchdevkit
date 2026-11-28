import { z } from 'zod';
import {
  type RuntimeAttribution,
  RuntimeAttributionSchema,
  type RuntimeThirdParty,
} from '../../contract/runtime-attribution.ts';
import type { RuntimeTargetSchema } from '../../contract/runtime-owner.ts';
import { createDeclarationStore } from '../target/declaration-store.ts';
import {
  DeclaredUnitSchema,
  type DeclaredUnitSighting,
  declaredUnitMatch,
} from '../target/unit-declarations.ts';

/**
 * «This on the node is somebody else's software, and I put it here.»
 *
 * The operator's statement, not a project's: a vendor's container that several
 * projects use, a tunnel, a Postgres from a package manager. None of it belongs
 * to a repository of this fleet, so the product declaration cannot say it — it
 * would have to name a repository that did not write the software — and until
 * this, every such unit read `unknown`, the word for a project that has not yet
 * declared itself.
 *
 * Kept beside the product declarations and matched by the same four shapes, so
 * «this entry is that target» has one answer. Attribution only, like them: it
 * grants no control and nothing that stops or starts reads it.
 */
export const NodeThirdPartyDeclarationSchema = z.strictObject({
  schema: z.literal('node-third-party-declaration/v1'),
  /** Who operates this software on the node; one file per declarer. */
  declaredBy: z.string().min(1).max(256),
  software: z
    .array(
      z.strictObject({
        vendor: z.string().min(1).max(256),
        product: z.string().min(1).max(256),
        units: z.array(DeclaredUnitSchema).min(1).max(64),
      }),
    )
    .min(1)
    .max(64),
});
export type NodeThirdPartyDeclaration = z.infer<typeof NodeThirdPartyDeclarationSchema>;

const store = createDeclarationStore({
  directory: 'third-party-declarations',
  schema: NodeThirdPartyDeclarationSchema,
  keyOf: (declaration) => declaration.declaredBy,
});

export const nodeThirdPartyDeclarationFile = store.file;
export const writeNodeThirdPartyDeclaration = store.write;
export const removeNodeThirdPartyDeclaration = store.remove;
export const readNodeThirdPartyDeclarations = store.read;

/**
 * What the operators' declarations say about one target, as one attribution.
 *
 * `null` when none of them names it. Two declarations naming it as different
 * software are a conflict, as two products on one unit are: neither is chosen.
 */
export function thirdPartyDeclarationAttribution(
  declarations: readonly NodeThirdPartyDeclaration[],
  target: z.infer<typeof RuntimeTargetSchema>,
  sighting?: DeclaredUnitSighting,
): RuntimeAttribution | null {
  const named: { thirdParty: RuntimeThirdParty; identity: string }[] = [];
  for (const declaration of declarations)
    for (const software of declaration.software)
      if (software.units.some((unit) => declaredUnitMatch(unit, target, sighting)))
        named.push({
          thirdParty: {
            evidence: 'operator-declaration',
            vendor: software.vendor,
            product: software.product,
            path: null,
            teamId: null,
            declaredBy: declaration.declaredBy,
          },
          identity: `third-party:${declaration.declaredBy}/${software.vendor}/${software.product}`,
        });
  const [first] = named;
  if (first === undefined) return null;
  const provenance: RuntimeAttribution['provenance'] = named.map((entry) => ({
    source: 'installation-declaration',
    identity: entry.identity,
    revision: null,
  }));
  const distinct = new Set(
    named.map((entry) => `${entry.thirdParty.vendor}\u0000${entry.thirdParty.product}`),
  );
  return RuntimeAttributionSchema.parse(
    distinct.size > 1
      ? { status: 'conflict', product: null, provenance }
      : {
          status: 'third-party',
          product: null,
          thirdParty: first.thirdParty,
          provenance: provenance.slice(0, 1),
        },
  );
}
