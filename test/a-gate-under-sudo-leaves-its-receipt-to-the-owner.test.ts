import { expect } from 'bun:test';
import { chmod, chown, cp, lstat, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from 'stitchdevkit/fs';
import { z } from 'zod';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import { requireProcess, runProcess, runProcessSync } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * `sudo bun run gates` from a developer's account: root writes the checkout's freshness receipt,
 * and the developer and root then ask `gate-status` about it. The receipt is the owner's — in the
 * owner's state directory, every level the gate created and the file given to the owner — so both
 * questions read one file and answer fresh.
 */

const privileged = testRequiring(missingFrom(needs.linux(), needs.root()));
const tempRoot = temporaryRoots();

/** The developer: the kernel's overflow account, which owns nothing of its own. */
const OWNER = { uid: 65534, gid: 65534 };
const repository = path.resolve(import.meta.dir, '..');
const source = (file: string) => JSON.stringify(path.join(repository, file));

/** What `scripts/gates.ts` does with a green whole run, then the question root asks after it. */
const GATE_PROGRAM = `
import { captureRunProof, recordRunProof } from ${source('scripts/gate-freshness-receipt.ts')};
import { inspectGateFreshness } from ${source('packages/sdk/src/gate-freshness.ts')};
const [checkout, home] = process.argv.slice(2);
const accountOf = async (uid) => {
  if (uid !== ${OWNER.uid}) throw new Error('asked for uid ' + uid);
  return { home, gid: ${OWNER.gid} };
};
const proof = await captureRunProof({ checkout, snapshotRoot: checkout, environment: Bun.env });
if (proof === null) throw new Error('a whole run proved nothing');
const recorded = await recordRunProof({ scope: { mode: 'full' }, checkout, proof, environment: Bun.env, accountOf });
const asRoot = recorded.written ? (await inspectGateFreshness({ root: checkout, environment: Bun.env, accountOf })).status : null;
console.log(JSON.stringify({ recorded, asRoot }));
`;

const GateOutcomeSchema = z.strictObject({
  recorded: z.strictObject({ written: z.boolean(), line: z.string() }),
  asRoot: z.string().nullable(),
});

async function developerCheckout(base: string): Promise<string> {
  const checkout = path.join(base, 'checkout');
  await mkdir(path.join(checkout, 'src'), { recursive: true });
  await writeFile(path.join(checkout, 'src/a.ts'), 'export const a = 1;\n');
  const git = (...args: string[]) => requireProcess(['git', ...args], checkout);
  await git('init', '-q', '-b', 'main');
  await git(
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'user.name=fixture',
    'add',
    '.',
  );
  await git(
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'user.name=fixture',
    'commit',
    '-q',
    '-m',
    'initial',
  );
  await requireProcess(['chown', '-R', `${OWNER.uid}:${OWNER.gid}`, checkout], base);
  return checkout;
}

/** A home of the owner whose `.local/state` root made, as an operator's tool once did. */
async function ownerHome(base: string, name: string): Promise<string> {
  const home = path.join(base, name);
  await mkdirExactMode(path.join(home, '.local', 'state'), {
    recursive: true,
    mode: 0o755,
  });
  await chown(home, OWNER.uid, OWNER.gid);
  return home;
}

async function gateUnderSudo(base: string, checkout: string, home: string) {
  const program = path.join(base, 'gate.ts');
  await writeFile(program, GATE_PROGRAM);
  const rootHome = path.join(base, 'root-home');
  await mkdir(rootHome, { recursive: true });
  const ran = await runProcess([process.execPath, program, checkout, home], base, {
    environment: {
      PATH: Bun.env.PATH ?? '/usr/bin:/bin',
      HOME: rootHome,
      SUDO_USER: 'nobody',
      SUDO_UID: String(OWNER.uid),
      SUDO_GID: String(OWNER.gid),
    },
  });
  if (ran.exitCode !== 0) throw new Error(`the gate program failed: ${ran.stderr}`);
  return GateOutcomeSchema.parse(JSON.parse(ran.stdout));
}

/**
 * The parser's native binding is required at run time and never bundled; the installed package
 * finds it in its `node_modules`, so the bundle is given the same, readable by the owner.
 */
async function carryParserBinding(cliDirectory: string) {
  const parser = path.dirname(
    Bun.resolveSync(
      'oxc-parser/package.json',
      path.join(repository, 'packages/sdk/quality'),
    ),
  );
  const target = path.join(cliDirectory, 'node_modules', '@oxc-parser');
  await cp(path.join(parser, '..', '@oxc-parser'), target, {
    recursive: true,
    dereference: true,
  });
  await requireProcess(
    ['chmod', '-R', 'a+rX', path.join(cliDirectory, 'node_modules')],
    cliDirectory,
  );
}

/** `devkit-quality gate-status` as the owner, from a bundle the owner can read. */
async function gateStatusAsOwner(base: string, checkout: string, home: string) {
  const bundle = path.join(base, 'cli', 'gate-status.js');
  await requireProcess(
    [
      process.execPath,
      'build',
      path.join(repository, 'packages/sdk/quality/src/semantic-cli.ts'),
      '--target',
      'bun',
      '--outfile',
      bundle,
    ],
    base,
  );
  await chmod(path.dirname(bundle), 0o755);
  await chmod(bundle, 0o644);
  await carryParserBinding(path.dirname(bundle));
  return runProcessSync([process.execPath, bundle, 'gate-status', checkout], checkout, {
    uid: OWNER.uid,
    gid: OWNER.gid,
    environment: { PATH: Bun.env.PATH ?? '/usr/bin:/bin', HOME: home },
  });
}

const modeAndOwner = async (target: string) => {
  const found = await lstat(target);
  return { uid: found.uid, mode: found.mode & 0o777 };
};

privileged(
  'a gate under sudo leaves the receipt to the owner, and the owner and root both read it fresh',
  async () => {
    // The owner must traverse to its checkout and home: the run's own scratch is root's alone.
    const base = await tempRoot.under('/tmp', 'devkit-unprivileged-');
    await chmod(base, 0o755);
    const checkout = await developerCheckout(base);
    const home = await ownerHome(base, 'home');

    const gate = await gateUnderSudo(base, checkout, home);
    expect(gate.recorded.written).toBe(true);
    expect(gate.asRoot).toBe('fresh');
    const store = path.join(home, '.local', 'state', 'stitchdevkit');
    const receipt = gate.recorded.line.replace('→ gate freshness receipt: ', '');
    expect(path.dirname(receipt)).toBe(path.join(store, 'gate-freshness'));
    expect(await modeAndOwner(store)).toEqual({ uid: OWNER.uid, mode: 0o700 });
    expect(await modeAndOwner(path.join(store, 'gate-freshness'))).toEqual({
      uid: OWNER.uid,
      mode: 0o700,
    });
    expect(await modeAndOwner(receipt)).toEqual({ uid: OWNER.uid, mode: 0o600 });
    // The level root made before is the operator's and stays as it was.
    expect(await modeAndOwner(path.join(home, '.local', 'state'))).toEqual({
      uid: 0,
      mode: 0o755,
    });

    const asOwner = await gateStatusAsOwner(base, checkout, home);
    expect(asOwner.stderr).toBe('');
    expect(asOwner.stdout).toStartWith('gate: fresh (');
    expect(asOwner.exitCode).toBe(0);
  },
  120_000,
);

privileged(
  "a gate under sudo refuses a receipt directory that is not the owner's instead of writing into it",
  async () => {
    const base = await tempRoot.under('/tmp', 'devkit-unprivileged-');
    await chmod(base, 0o755);
    const checkout = await developerCheckout(base);

    const rootsDirectory = await ownerHome(base, 'home-with-a-root-directory');
    await mkdirExactMode(path.join(rootsDirectory, '.local', 'state', 'stitchdevkit'), {
      recursive: false,
      mode: 0o750,
    });
    const intoRoots = await gateUnderSudo(base, checkout, rootsDirectory);
    expect(intoRoots.recorded.written).toBe(false);
    expect(intoRoots.recorded.line).toContain('gate-freshness-store-not-owners');
    expect(intoRoots.recorded.line).toContain('a directory of uid 0');

    const linked = await ownerHome(base, 'home-with-a-link');
    const elsewhere = path.join(base, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, path.join(linked, '.local', 'state', 'stitchdevkit'));
    const throughLink = await gateUnderSudo(base, checkout, linked);
    expect(throughLink.recorded.written).toBe(false);
    expect(throughLink.recorded.line).toContain('a symbolic link');
    expect((await lstat(path.join(elsewhere))).uid).toBe(0);
    expect(await Array.fromAsync(new Bun.Glob('**').scan({ cwd: elsewhere }))).toEqual(
      [],
    );
  },
  120_000,
);
