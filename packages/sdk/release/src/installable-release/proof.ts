import path from 'node:path';
import {
  PRODUCT_INSTALLER_EXIT,
  PRODUCT_RELEASE_FILES,
  type ProductDescription,
  ProductDescriptionSchema,
} from 'stitchkit/products';
import { createProductInstaller } from 'stitchkit/products/install';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { compareSemanticVersions } from '../../../src/semantic-version.ts';
import {
  type ProductInstallerCheck,
  type ProductInstallerProof,
  ProductInstallerProofSchema,
} from './contract.ts';
import { InstallableReleaseError } from './error.ts';
import type { ProductInstallerDeclaration } from './installer.ts';
import { Proof } from './proof-bench.ts';
import { changedData } from './proof-data.ts';
import { refusedDownload } from './proof-download.ts';
import { earlierInstallation } from './proof-earlier.ts';
import { Broken, expectDone, expectRefusal } from './proof-expectations.ts';
import { commandHere, type ProofRelease } from './proof-home.ts';
import { whyNotHere } from './proof-machine.ts';
import { interruption, simultaneous } from './proof-races.ts';
import { damagedFiles, foreignCommand, foreignSignature } from './proof-refusals.ts';
import { returns } from './proof-return.ts';
import { verifyInstallableRelease } from './verify.ts';

const { refused, unverified } = PRODUCT_INSTALLER_EXIT;

export interface ProveProductInstallerOptions {
  readonly product: ProductDescription;
  /** What `install.sh` is written from. Without it an `earlier` installation is not judged. */
  readonly installer?: ProductInstallerDeclaration;
  /** The release to prove: a folder sealed by `sealInstallableRelease`, signed or not. */
  readonly folder: string;
  /** Another release of the product with a lower version: what is updated from and refused. */
  readonly olderFolder: string;
  /** Laid over the few variables an installer gets, a warm package cache for one. */
  readonly environment?: Readonly<Record<string, string>>;
  readonly onCheck?: (check: ProductInstallerCheck) => void;
}

/** The way an application goes: a plan, its digest, and what the machine answers afterwards. */
async function familyInstaller(
  proof: Proof,
  older: ProofRelease,
  newer: ProofRelease,
): Promise<string> {
  const home = await proof.home();
  const { id } = proof.product;
  const command = commandHere(proof.product);
  const inside = command.startsWith('~/')
    ? command
    : `~/${await binFolder(proof, older)}`;
  const seen: string[] = [];
  for (const release of [older, newer]) {
    const installer = createProductInstaller({
      machine: home.machine(),
      products: [
        {
          product: { ...proof.product, command: inside },
          source: { kind: 'folder', path: release.folder },
        },
      ],
    });
    const plan = await installer.plan({ products: [id] });
    if (plan.digest === null)
      throw new Broken(
        `the plan is empty: ${plan.products[0]?.refusal?.reason ?? plan.products[0]?.action}`,
      );
    const { outcome, steps } = await installer.apply({
      products: [id],
      digest: plan.digest,
    });
    const step = steps.find(({ product }) => product === id);
    if (outcome !== 'done' || step?.reason != null)
      throw new Broken(
        `${release.version}: ${outcome}, ${step?.reason ?? 'no reason given'}`,
      );
    seen.push(`${plan.products[0]?.action} ${release.version}`);
    const [state] = await installer.status({ products: [id], checkLatest: false });
    if (state?.status == null)
      throw new Broken(`${release.version} gives no brief status: ${state?.reason}`);
  }
  return `${seen.join(', ')} through stitchkit/products/install`;
}

/** Where the installer puts the command, seen from a home that has the product. */
async function binFolder(proof: Proof, release: ProofRelease): Promise<string> {
  const home = await proof.homeWith(release);
  const command = await home.command();
  if (command === null) throw new Broken('the command is in no bin folder of the home');
  return path.relative(home.root, command);
}

async function runChecks(proof: Proof, older: ProofRelease, newer: ProofRelease) {
  const main = await proof.home();
  const installed = await proof.check(
    'first-install',
    async () =>
      await expectDone(main, await main.install(older), older, 'installed', null),
  );
  if (!installed) return;
  await proof.check('bare-terminal', async () => {
    const { version, said } = await main.bareVersion();
    if (version !== older.version)
      throw new Broken(
        `with only HOME and the programs of the system the command does not start: ${said}`,
      );
    return `with only HOME and the programs of the system the command answers ${version}`;
  });
  await proof.check('brief-status', async () => {
    const status = await main.briefStatus();
    if (typeof status === 'string') throw new Broken(`status --brief --json: ${status}`);
    if (status.version !== older.version)
      throw new Broken(
        `status --brief --json names ${status.version}, not ${older.version}`,
      );
    return `${status.tool} ${status.version}, configured ${status.configured}, ${status.daemonState}`;
  });
  const updated = await proof.check(
    'update',
    async () =>
      await expectDone(main, await main.install(newer), newer, 'updated', older.version),
  );
  if (updated) {
    await proof.check(
      'repeat',
      async () =>
        await expectDone(main, await main.install(newer), newer, 'noop', newer.version),
    );
    await proof.check(
      'downgrade',
      async () =>
        await expectRefusal(
          main,
          await main.install(older),
          [refused],
          newer.version,
          `${older.version} over ${newer.version}`,
        ),
    );
    await proof.check('return', () => returns(proof, main, older, newer));
  }
}

/**
 * Prove an installer follows the release contract of the family by running it: into clean home
 * folders, again, over a newer version, with every file damaged, stopped half way and twice at the
 * same time, and through the installer applications use.
 *
 * It runs the installer for real. One that manages a service of the whole machine reaches it from
 * here too: prove such a product in a container or on an account of its own.
 */
export async function proveProductInstaller(
  options: ProveProductInstallerOptions,
): Promise<ProductInstallerProof> {
  const product = ProductDescriptionSchema.parse(options.product);
  const command = commandHere(product);
  if (command.startsWith('/'))
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      `${command} is outside every home folder, so a clean one proves nothing about it`,
    );
  const [{ manifest }, { manifest: olderManifest }] = await Promise.all([
    verifyInstallableRelease({ folder: options.folder, product, unsigned: true }),
    verifyInstallableRelease({ folder: options.olderFolder, product, unsigned: true }),
  ]);
  if (compareSemanticVersions(olderManifest.version, manifest.version) >= 0)
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      `the older release is ${olderManifest.version}, which is not below ${manifest.version}`,
    );
  return await withRunScratch({ prefix: 'product-installer-proof' }, async (scratch) => {
    const proof = new Proof(scratch.root, options, product);
    const conclude = (because?: string) => {
      const checks = proof.finish(because);
      return ProductInstallerProofSchema.parse({
        schema: 'product-installer-proof/v1',
        tool: product.id,
        version: manifest.version,
        olderVersion: olderManifest.version,
        ok: checks.every((check) => check.outcome === 'passed'),
        checks,
      });
    };
    const reason = await whyNotHere({
      installers: [options.folder, options.olderFolder].map((folder) =>
        path.join(folder, PRODUCT_RELEASE_FILES.installer),
      ),
    });
    if (reason !== null) return conclude(reason);
    const older = await proof.release('older', options.olderFolder, olderManifest);
    const newer = await proof.release('newer', options.folder, manifest);
    await runChecks(proof, older, newer);

    if (proof.checks[0]?.outcome === 'passed') {
      await proof.check('changed-data', () =>
        changedData(proof, options.installer, older, newer, manifest),
      );
      let guarded = await proof.homeWith(older);
      /* What one check let in must not be read as the failure of the next. */
      const holding = async () => {
        if ((await guarded.version()) !== older.version)
          guarded = await proof.homeWith(older);
        return guarded;
      };
      await proof.check('damaged-file', async () => damagedFiles(proof, older, newer));
      await proof.check('foreign-signature', async () =>
        foreignSignature(proof, await holding(), newer, older.version),
      );
      await proof.check('another-version', async () => {
        const home = await holding();
        return await expectRefusal(
          home,
          await home.install(newer, { version: '999.0.0' }),
          [refused, unverified],
          older.version,
          `${newer.version} asked for as 999.0.0`,
        );
      });
      await proof.check('refused-download', () => refusedDownload(proof, newer));
      await proof.check('foreign-command', () => foreignCommand(proof, older, newer));
      await proof.check('earlier-installation', () =>
        earlierInstallation(proof, options.installer, older, newer),
      );
      await proof.check('two-signatures', async () => {
        const both = await proof.release('two-keys', options.folder, manifest, true);
        const home = await proof.homeWith(older);
        return await expectDone(
          home,
          await home.install(both),
          newer,
          'updated',
          older.version,
        );
      });
      await proof.check('interruption', () => interruption(proof, older, newer));
      await proof.check('two-at-once', () => simultaneous(proof, newer));
      await proof.check('family-installer', () => familyInstaller(proof, older, newer));
    }
    return conclude();
  });
}
