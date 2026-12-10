import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from 'stitchdevkit';
import { requireProcess } from './run-process.ts';

const REPOSITORY_ROOT = path.resolve(import.meta.dir, '../..');
export const INSTALL_SCRIPT = path.join(REPOSITORY_ROOT, 'contrib/install.sh');

const signingKeys = generateKeyPairSync('ed25519');
const publicKeyPem = String(
  signingKeys.publicKey.export({ type: 'spki', format: 'pem' }),
);

export interface SyntheticReleaseOptions {
  version?: string;
  packageName?: string;
  binRel?: string;
  cliBody?: string;
  omitCli?: boolean;
  appsInstallBinRel?: string;
  appsInstallBody?: string;
}

export interface SyntheticRelease {
  releaseDir: string;
  pubKeyPath: string;
  tarballPath: string;
  version: string;
}

export async function buildSignedReleaseFixture(
  root: string,
  name: string,
  options: SyntheticReleaseOptions = {},
): Promise<SyntheticRelease> {
  const version = options.version ?? '0.99.1';
  const packageName = options.packageName ?? 'stitchdevkit';
  const binRel = options.binRel ?? 'release/src/devkit-cli.js';
  const stageDir = path.join(root, `${name}-stage`);
  const pkgDir = path.join(stageDir, 'package');
  const releaseDir = path.join(root, `${name}-release`);
  await mkdir(pkgDir, { recursive: true });
  await mkdir(releaseDir, { recursive: true });

  const appsInstallBinRel =
    options.appsInstallBinRel ??
    (options.appsInstallBody !== undefined
      ? 'release/src/host-apps/install-cli.js'
      : undefined);

  await writeFile(
    path.join(pkgDir, 'package.json'),
    `${JSON.stringify(
      {
        name: packageName,
        version,
        type: 'module',
        bin: {
          devkit: binRel,
        },
        ...(appsInstallBinRel
          ? { entrypoints: { 'apps-install': appsInstallBinRel } }
          : {}),
      },
      null,
      2,
    )}\n`,
  );

  if (!options.omitCli) {
    const cliRel = binRel.replace(/^\.\//, '');
    const cliPath = path.join(pkgDir, cliRel);
    await mkdir(path.dirname(cliPath), { recursive: true });
    await writeFile(
      cliPath,
      options.cliBody ??
        `if (process.argv.includes('--version')) {\n  console.log('devkit ${version}');\n  process.exit(0);\n}\nconsole.log('ok');\n`,
    );
  }
  if (appsInstallBinRel && options.appsInstallBody !== undefined) {
    const appsPath = path.join(pkgDir, appsInstallBinRel.replace(/^\.\//, ''));
    await mkdir(path.dirname(appsPath), { recursive: true });
    await writeFile(appsPath, options.appsInstallBody);
  }

  const tarballName = `stitchdevkit-${version}.tgz`;
  const tarballPath = path.join(releaseDir, tarballName);
  await requireProcess(['tar', '-czf', tarballPath, '-C', stageDir, 'package'], root);
  const digest = await fileSha256(tarballPath);
  const sumsText = `${digest}  ${tarballName}\n`;
  const sumsPath = path.join(releaseDir, 'SHA256SUMS');
  await writeFile(sumsPath, sumsText);
  const signature = sign(null, Buffer.from(sumsText, 'utf8'), signingKeys.privateKey);
  await writeFile(path.join(releaseDir, 'SHA256SUMS.sig'), signature);

  const pubKeyPath = path.join(root, `${name}-public.pem`);
  await writeFile(pubKeyPath, publicKeyPem);

  return { releaseDir, pubKeyPath, tarballPath, version };
}

export async function createPosixOnlyBinDir(root: string): Promise<string> {
  const binDir = path.join(root, 'posix-only-bin');
  await mkdir(binDir, { recursive: true });
  const tools = ['uname', 'awk', 'sed', 'head', 'grep', 'rm', 'rmdir', 'cat'];
  for (const tool of tools) {
    const resolved = Bun.which(tool);
    if (!resolved) throw new Error(`Missing required POSIX tool on host: ${tool}`);
    await symlink(resolved, path.join(binDir, tool));
  }
  return binDir;
}
