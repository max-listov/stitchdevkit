import { generateKeyPairSync, sign } from 'node:crypto';
import { copyFile, cp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PRODUCT_RELEASE_FILES,
  type ProductDescription,
  type ProductReleaseManifest,
} from 'stitchkit/products';
import { PRODUCT_INSTALLER_CHECKS, type ProductInstallerCheck } from './contract.ts';
import { expectDone } from './proof-expectations.ts';
import { ProofHome, type ProofRelease } from './proof-home.ts';
import { productFields, sealInstallableRelease } from './seal.ts';

interface ProofOptions {
  readonly environment?: Readonly<Record<string, string>>;
  readonly onCheck?: (check: ProductInstallerCheck) => void;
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
export class Proof {
  readonly checks: ProductInstallerCheck[] = [];
  readonly #own = keyPair();
  readonly #foreign = keyPair();
  /** The product with the key of the proof in place of its own. */
  readonly product: ProductDescription;
  #homes = 0;
  #shortest = Number.POSITIVE_INFINITY;

  constructor(
    readonly root: string,
    private readonly options: ProofOptions,
    product: ProductDescription,
  ) {
    this.product = { ...product, publicKeys: { proof: this.#own.publicPem } };
  }

  /** The shortest installation seen: what an interruption is timed by. */
  get shortest(): number {
    return this.#shortest;
  }

  /** What the caller lays over the environment of an installer. */
  get environment(): Readonly<Record<string, string>> {
    return this.options.environment ?? {};
  }

  signedByAnother(sums: Uint8Array): Uint8Array {
    return sign(null, sums, this.#foreign.privateKey);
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
            ...this.product,
            publicKeys: {
              foreign: this.#foreign.publicPem,
              proof: this.#own.publicPem,
            },
          }
        : this.product,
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
      this.product,
      this.#publicKeyFile,
      {
        BUN_INSTALL_CACHE_DIR: path.join(this.root, 'package-cache'),
        ...this.environment,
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
}
