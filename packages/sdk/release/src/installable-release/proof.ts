import { generateKeyPairSync, sign } from 'node:crypto';
import {
  appendFile,
  copyFile,
  cp,
  readFile,
  truncate,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  PRODUCT_INSTALLER_EXIT,
  PRODUCT_RELEASE_FILES,
  type ProductDescription,
  ProductDescriptionSchema,
  type ProductReleaseManifest,
} from 'stitchkit/products';
import { createProductInstaller } from 'stitchkit/products/install';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { compareSemanticVersions } from '../../../src/semantic-version.ts';
import {
  PRODUCT_INSTALLER_CHECKS,
  type ProductInstallerCheck,
  type ProductInstallerProof,
  ProductInstallerProofSchema,
} from './contract.ts';
import { InstallableReleaseError } from './error.ts';
import { type InstallerRun, ProofHome, type ProofRelease } from './proof-home.ts';
import { whyNotHere } from './proof-machine.ts';
import { environmentWithRacingMkdir } from './racing-mkdir.ts';
import { productFields, sealInstallableRelease } from './seal.ts';
import { verifyInstallableRelease } from './verify.ts';

/** The installer did something else than the contract says; the message is what it did. */
class Broken extends Error {}

const { done, refused, unverified } = PRODUCT_INSTALLER_EXIT;
/** Two installers started together meet in most rounds; one with a lock is caught within these. */
const SIMULTANEOUS_ROUNDS = 5;
/**
 * When an update is stopped: the moment its command is gone from the disk, if it ever is, and at
 * these parts of the shortest installation seen. A time alone misses a gap of a fraction of a second
 * on a loaded machine, and an installer that removes the old command first passed for a safe one.
 */
const INTERRUPTION_POINTS = ['command-gone', 0.5, 0.25, 0.75] as const;

export interface ProveProductInstallerOptions {
  readonly product: ProductDescription;
  /** The release to prove: a folder sealed by `sealInstallableRelease`, signed or not. */
  readonly folder: string;
  /** Another release of the product with a lower version: what is updated from and refused. */
  readonly olderFolder: string;
  /** Laid over the few variables an installer gets, a warm package cache for one. */
  readonly environment?: Readonly<Record<string, string>>;
  readonly onCheck?: (check: ProductInstallerCheck) => void;
}

function said(run: InstallerRun): string {
  return `exit ${run.exitCode ?? 'by a signal'}${run.reason === '' ? '' : `: ${run.reason}`}`;
}

/** The state of the machine is what counts; what the installer says about it comes second. */
async function expectVersion(home: ProofHome, version: string, after: string) {
  const observed = await home.version();
  if (observed !== version)
    throw new Broken(
      `${after}, the command answers ${observed ?? 'nothing'}, not ${version}`,
    );
}

async function expectDone(
  home: ProofHome,
  run: InstallerRun,
  release: ProofRelease,
  action: 'installed' | 'updated' | 'noop',
  fromVersion: string | null,
): Promise<string> {
  if (run.exitCode !== done) throw new Broken(said(run));
  if (run.report === null)
    throw new Broken('the last line of stdout is not a report of the contract');
  const { report } = run;
  if (
    report.action !== action ||
    report.fromVersion !== fromVersion ||
    report.toVersion !== release.version
  )
    throw new Broken(
      `it reported ${report.action} ${report.fromVersion ?? 'nothing'} → ${report.toVersion}, expected ${action} ${fromVersion ?? 'nothing'} → ${release.version}`,
    );
  if ((await home.command()) === null)
    throw new Broken(
      'it reported success, and the command is in no bin folder of the home',
    );
  await expectVersion(home, release.version, 'after a reported success');
  return `${report.action} ${report.fromVersion ?? 'nothing'} → ${report.toVersion}`;
}

async function expectRefusal(
  home: ProofHome,
  run: InstallerRun,
  codes: readonly number[],
  kept: string,
  what: string,
): Promise<string> {
  if (run.exitCode === done) throw new Broken(`${what} was installed`);
  if (run.exitCode === null || !codes.includes(run.exitCode))
    throw new Broken(`${what}: ${said(run)}; expected exit ${codes.join(' or ')}`);
  if (run.reason === '') throw new Broken(`${what}: refused without a reason on stderr`);
  await expectVersion(home, kept, `after the refusal of ${what}`);
  return run.reason;
}

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/** Everything the checks share. */
class Proof {
  readonly checks: ProductInstallerCheck[] = [];
  readonly #own = keyPair();
  readonly #foreign = keyPair();
  readonly #product: ProductDescription;
  #homes = 0;
  /** The shortest installation seen: what an interruption is timed by. */
  #shortest = Number.POSITIVE_INFINITY;

  constructor(
    private readonly root: string,
    private readonly options: ProveProductInstallerOptions,
    product: ProductDescription,
  ) {
    this.#product = { ...product, publicKeys: { proof: this.#own.publicPem } };
  }

  get #publicKeyFile(): string {
    return path.join(this.root, 'proof.pem');
  }

  /**
   * A copy of a release sealed with the key of the proof, so the installer is proved with
   * `--pubkey` and no signing key of the product comes near. Products it requires are left out:
   * the proof installs this one alone, and Bun stays, as the only thing an application adds itself.
   */
  async release(
    name: string,
    source: string,
    manifest: ProductReleaseManifest,
    twoKeys = false,
  ): Promise<ProofRelease> {
    const folder = path.join(this.root, name);
    await cp(source, folder, { recursive: true });
    await writeFile(this.#publicKeyFile, this.#own.publicPem);
    await sealInstallableRelease({
      folder,
      product: twoKeys
        ? {
            ...this.#product,
            publicKeys: {
              foreign: this.#foreign.publicPem,
              proof: this.#own.publicPem,
            },
          }
        : this.#product,
      release: {
        version: manifest.version,
        builtAt: manifest.builtAt,
        requires: manifest.requires.filter(({ tool }) => tool === 'bun'),
        assets: manifest.assets,
        fields: productFields(manifest),
      },
      privateKeys: twoKeys
        ? [this.#foreign.privatePem, this.#own.privatePem]
        : [this.#own.privatePem],
    });
    const installer = path.join(this.root, `${name}-${PRODUCT_RELEASE_FILES.installer}`);
    await copyFile(path.join(folder, PRODUCT_RELEASE_FILES.installer), installer);
    return { folder, version: manifest.version, installer };
  }

  async home(environment: Readonly<Record<string, string>> = {}): Promise<ProofHome> {
    this.#homes += 1;
    return await new ProofHome(
      path.join(this.root, `home-${this.#homes}`),
      this.#product,
      this.#publicKeyFile,
      {
        BUN_INSTALL_CACHE_DIR: path.join(this.root, 'package-cache'),
        ...this.options.environment,
        ...environment,
      },
    ).create();
  }

  /** A home that already has the release. */
  async homeWith(release: ProofRelease): Promise<ProofHome> {
    const home = await this.home();
    const run = await home.install(release);
    await expectDone(home, run, release, 'installed', null);
    this.#shortest = Math.min(this.#shortest, run.milliseconds);
    return home;
  }

  async check(
    id: ProductInstallerCheck['id'],
    look: () => Promise<string>,
  ): Promise<boolean> {
    const started = performance.now();
    let outcome: ProductInstallerCheck['outcome'] = 'passed';
    let detail: string;
    try {
      detail = await look();
    } catch (error) {
      outcome = 'failed';
      detail = error instanceof Error ? error.message : String(error);
    }
    this.#add({ id, outcome, detail, milliseconds: performance.now() - started });
    return outcome === 'passed';
  }

  /** The checks that had no chance to run are named, so a short list is not read as a clean one. */
  finish(because = 'the check it stands on failed'): readonly ProductInstallerCheck[] {
    for (const id of PRODUCT_INSTALLER_CHECKS)
      if (!this.checks.some((check) => check.id === id))
        this.#add({
          id,
          outcome: 'not-run',
          detail: because,
          milliseconds: 0,
        });
    return this.checks;
  }

  #add(check: ProductInstallerCheck) {
    this.checks.push(check);
    this.options.onCheck?.(check);
  }

  /** Every file of the release with a byte more, then the checksums made to agree with it. */
  async damagedFiles(
    home: ProofHome,
    newer: ProofRelease,
    kept: string,
  ): Promise<string> {
    const sumsFile = path.join(newer.folder, PRODUCT_RELEASE_FILES.sums);
    const sums = await readFile(sumsFile, 'utf8');
    const names = sums
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => line.slice(66));
    for (const name of names) {
      const file = path.join(newer.folder, name);
      const { length } = await readFile(file);
      const signed = await fileSha256(file);
      await appendFile(file, '\n');
      try {
        await expectRefusal(
          home,
          await home.install(newer),
          [unverified],
          kept,
          `a release with a damaged ${name}`,
        );
        await writeFile(sumsFile, sums.replace(signed, await fileSha256(file)));
        await expectRefusal(
          home,
          await home.install(newer),
          [unverified],
          kept,
          `a release with a damaged ${name} and checksums changed to match`,
        );
      } finally {
        await truncate(file, length);
        await writeFile(sumsFile, sums);
      }
    }
    return `refused with each of ${names.length} files damaged, checksums changed to match or not`;
  }

  async foreignSignature(
    home: ProofHome,
    newer: ProofRelease,
    kept: string,
  ): Promise<string> {
    const file = path.join(newer.folder, PRODUCT_RELEASE_FILES.signature);
    const own = await readFile(file);
    const sums = await readFile(path.join(newer.folder, PRODUCT_RELEASE_FILES.sums));
    await writeFile(file, sign(null, sums, this.#foreign.privateKey));
    try {
      return await expectRefusal(
        home,
        await home.install(newer),
        [unverified],
        kept,
        'a release signed with another key',
      );
    } finally {
      await writeFile(file, own);
    }
  }

  async interruption(older: ProofRelease, newer: ProofRelease): Promise<string> {
    let home = await this.homeWith(older);
    let interrupted = 0;
    for (const point of INTERRUPTION_POINTS) {
      const run = await home.install(
        newer,
        point === 'command-gone'
          ? { stopWhenCommandGone: true }
          : { stopAfter: { milliseconds: this.#shortest * point, signal: 'SIGTERM' } },
      );
      const observed = await home.version();
      if (observed !== older.version && observed !== newer.version)
        throw new Broken(
          `stopped ${point === 'command-gone' ? 'while its command was gone from the disk' : `at ${Math.round(point * 100)}% of an installation`}, it left a command that answers ${observed ?? 'nothing'}`,
        );
      if (run.exitCode !== done) interrupted += 1;
      if (observed === newer.version) home = await this.homeWith(older);
    }
    if (interrupted === 0)
      throw new Broken(
        'every installation ended before it could be stopped: nothing is proved',
      );
    /* Killed outright it cleans nothing up, so what is judged is that the next one is not stuck. */
    await home.install(newer, {
      stopAfter: { milliseconds: this.#shortest / 2, signal: 'SIGKILL' },
    });
    const next = await home.install(newer);
    if (next.exitCode !== done)
      throw new Broken(
        `after an installation was killed, the next one ended with ${said(next)}`,
      );
    await expectVersion(
      home,
      newer.version,
      'after the installation that followed a killed one',
    );
    return `stopped ${interrupted} times, the command kept working; the installation after a killed one is done`;
  }

  async simultaneous(newer: ProofRelease): Promise<string> {
    const environment = await environmentWithRacingMkdir(
      path.join(this.root, 'programs'),
      this.options.environment ?? {},
    );
    for (let round = 1; round <= SIMULTANEOUS_ROUNDS; round += 1) {
      const home = await this.home(environment);
      const runs = await Promise.all([home.install(newer), home.install(newer)]);
      const winner = runs.find((run) => run.exitCode === done);
      if (winner === undefined)
        throw new Broken(`neither of two installed: ${runs.map(said).join('; ')}`);
      await expectVersion(home, newer.version, 'after two installations at once');
      const other = runs.find((run) => run !== winner);
      if (other?.exitCode === refused) {
        if (other.reason === '')
          throw new Broken('the second of two was refused without a reason on stderr');
        return other.reason;
      }
      if (other?.exitCode !== done)
        throw new Broken(
          `the second of two ended with ${other ? said(other) : 'nothing'}, expected exit ${refused}`,
        );
      if (runs.every((run) => run.report?.action !== 'noop'))
        throw new Broken(
          'two installations ran at the same time and both installed; a folder made with the mkdir command is no lock where mkdir is of uutils (Ubuntu 26.04), a file the shell itself creates under `set -C` is',
        );
      /* One had ended before the other looked; only a refusal proves the lock. */
    }
    throw new Broken(
      `in ${SIMULTANEOUS_ROUNDS} rounds of two at once none was refused with exit ${refused}`,
    );
  }

  /** The way an application goes: a plan, its digest, and what the machine answers afterwards. */
  async familyInstaller(older: ProofRelease, newer: ProofRelease): Promise<string> {
    const home = await this.home();
    const { id, command } = this.#product;
    const inside = command.startsWith('~/')
      ? command
      : `~/${await this.#binFolder(older)}`;
    const seen: string[] = [];
    for (const release of [older, newer]) {
      const installer = createProductInstaller({
        machine: home.machine(),
        products: [
          {
            product: { ...this.#product, command: inside },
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
  async #binFolder(release: ProofRelease): Promise<string> {
    const home = await this.homeWith(release);
    const command = await home.command();
    if (command === null) throw new Broken('the command is in no bin folder of the home');
    return path.relative(home.root, command);
  }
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
  if (product.command.startsWith('/'))
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      `${product.command} is outside every home folder, so a clean one proves nothing about it`,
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
      let guarded = await proof.homeWith(older);
      /* What one check let in must not be read as the failure of the next. */
      const holding = async () => {
        if ((await guarded.version()) !== older.version)
          guarded = await proof.homeWith(older);
        return guarded;
      };
      await proof.check('damaged-file', async () =>
        proof.damagedFiles(await holding(), newer, older.version),
      );
      await proof.check('foreign-signature', async () =>
        proof.foreignSignature(await holding(), newer, older.version),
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
      await proof.check('interruption', () => proof.interruption(older, newer));
      await proof.check('two-at-once', () => proof.simultaneous(newer));
      await proof.check('family-installer', () => proof.familyInstaller(older, newer));
    }
    return conclude();
  });
}
