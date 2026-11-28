import path from 'node:path';
import type { ReleaseOriginEvidence } from '../release-origin-contract.ts';
import type { ReleaseBinding } from '../signed-release-record.ts';
import { type ConsumerInstallDeclaration, createConsumerInstallPlan } from './install.ts';
import { createConsumerUpdatePlan } from './plan.ts';
import type {
  ConsumerUpdateResult,
  HistoricalReference,
  StaleReference,
} from './schemas.ts';
import { scanConsumerReferences } from './stale-references.ts';

export async function planConsumerUpdate(input: {
  consumerRoot: string;
  suiteManifestPath: string;
  releaseOrigin?: ReleaseOriginEvidence | null;
  binding?: Partial<ReleaseBinding>;
  install?: ConsumerInstallDeclaration;
  align?: boolean;
}): Promise<{
  plan: Awaited<ReturnType<typeof createConsumerUpdatePlan>>;
  staleReferences: StaleReference[];
  historicalReferences: HistoricalReference[];
  digestScan: ConsumerUpdateResult['digestScan'];
}> {
  const created = input.install
    ? await createConsumerInstallPlan({ ...input, declaration: input.install })
    : await createConsumerUpdatePlan(input);
  /*
   * The pins searched for are the previous release's own digests, taken from the state the update
   * replaces. Nothing is remembered in the receipt: once the update is committed there is nothing
   * left to find, and a pin that outlives it is caught by the verification, which holds the
   * installed release to the digest its signed record names.
   */
  const { staleReferences: references, historicalReferences } =
    await scanConsumerReferences({
      consumerRoot: created.consumerRoot,
      previousPins: created.previousPins.map((pin) => pin.from),
      removedFiles: created.retiredFiles,
      ownedFiles: [
        created.receiptPath,
        ...Object.keys(created.packageContents),
        ...created.installRoots.map((root) => path.join(root, 'bun.lock')),
      ],
    });
  const replacementOf = new Map<string, string | null>();
  for (const pin of created.previousPins) replacementOf.set(pin.from, pin.to);
  const staleReferences = references.map((reference) => {
    const replacement =
      reference.kind === 'digest' ? replacementOf.get(reference.name) : null;
    return replacement ? { ...reference, replacement } : reference;
  });
  return {
    plan: created,
    staleReferences,
    historicalReferences,
    digestScan: created.previousPins.length > 0 ? 'performed' : 'skipped-no-prior-suite',
  };
}
