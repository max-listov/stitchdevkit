import { realpathSync } from 'node:fs';
import { lchown, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { RELEASE_STATE_ROOT_ENV } from './application-state-root.ts';
import { sha256Hex } from './canonical-json.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { isMissing, lstatOrNull } from './fs-presence.ts';
import { type OsAccountLookup, osAccountOf } from './os-account.ts';

/**
 * Where the gate freshness receipt of a checkout lives, and whose it is.
 *
 * A receipt belongs to the account that owns the checkout: the one that edits it and asks
 * `gate-status` about it. Every writer (`bun run gates`, `devkit-verify --gate`) and every
 * reader (`devkit-quality gate-status`) finds it by the same rule, from facts all of them
 * see — the checkout and its owner — so a gate started through `sudo` and a status asked by the
 * owner, or by root, name one file:
 *
 * - the process is the owner: its own state root, `XDG_STATE_HOME` or else `HOME/.local/state`,
 *   as the environment declares it;
 * - the process is another account (root writing for the owner): the owner's home from the
 *   account database, `<home>/.local/state`, because the owner's environment is not visible to
 *   root. Every directory it creates there, and the receipt, are given to the owner.
 *
 * An owner who moved `XDG_STATE_HOME` elsewhere reads root's receipts only where the two agree.
 */

export type GateFreshnessEnvironment = Readonly<
  Record<string, string | undefined>
> | null;

/** The account a receipt is written for when the writing process is not that account. */
export interface GateFreshnessOwner {
  readonly uid: number;
  readonly gid: number;
}

export interface GateFreshnessStore {
  readonly receiptPath: string;
  /** The checkout's owner when this process is another account; `null` when it is the owner. */
  readonly foreignOwner: GateFreshnessOwner | null;
}

const STORE_DIRECTORY_MODE = 0o700;
const RECEIPT_MODE = 0o600;

function canonicalRootPathSync(root: string): string {
  const resolved = path.resolve(root);
  try {
    return realpathSync(resolved);
  } catch (error) {
    if (isMissing(error)) return resolved;
    throw error;
  }
}

function receiptFile(stateHome: string, root: string): string {
  return path.join(
    stateHome,
    'stitchdevkit',
    'gate-freshness',
    `${sha256Hex(canonicalRootPathSync(root))}.json`,
  );
}

/**
 * Where the last whole gate receipt of a checkout is kept beside its receipt. A selective run
 * replaces the receipt of a tree it changed, and a later selection still needs the tree the last
 * whole run proved: that run is the one every test was proven on, so it is the only base a
 * selection may count from.
 */
export function wholeGateReceiptPathOf(receiptPath: string): string {
  return receiptPath.replace(/\.json$/u, '.whole.json');
}

function declaredStateHome(environment: NonNullable<GateFreshnessEnvironment>) {
  const { XDG_STATE_HOME: xdgState, HOME: home } = environment;
  if (xdgState !== undefined && path.isAbsolute(xdgState)) return xdgState;
  if (home !== undefined && path.isAbsolute(home))
    return path.join(home, '.local', 'state');
  return null;
}

/**
 * The store of `root`'s receipt, or `null` when this process is the owner and its environment
 * declares no absolute `XDG_STATE_HOME` or `HOME` (or no environment at all).
 */
export async function resolveGateFreshnessStore(input: {
  root: string;
  environment?: GateFreshnessEnvironment;
  accountOf?: OsAccountLookup;
}): Promise<GateFreshnessStore | null> {
  const environment = input.environment === undefined ? Bun.env : input.environment;
  if (environment === null) return null;
  const ownerUid = (await stat(input.root)).uid;
  const processUid = process.geteuid?.();
  if (processUid === undefined || processUid === ownerUid) {
    const stateHome = declaredStateHome(environment);
    return stateHome === null
      ? null
      : { receiptPath: receiptFile(stateHome, input.root), foreignOwner: null };
  }
  const account = await (input.accountOf ?? osAccountOf)(ownerUid);
  return {
    receiptPath: receiptFile(path.join(account.home, '.local', 'state'), input.root),
    foreignOwner: { uid: ownerUid, gid: account.gid },
  };
}

/**
 * Why this run writes no receipt, or `null` when it writes one. A release proves its candidate
 * in a copy of its own (`DEVKIT_GATE_SKIP_FRESHNESS_RECEIPT=1` for DevKit's gates, the release state
 * root for a consumer's): a receipt there would name a directory that is gone after the release.
 */
export function gateFreshnessReceiptWaived(
  environment: Readonly<Record<string, string | undefined>>,
): string | null {
  if (environment.DEVKIT_GATE_SKIP_FRESHNESS_RECEIPT === '1')
    return 'DEVKIT_GATE_SKIP_FRESHNESS_RECEIPT=1';
  if (environment[RELEASE_STATE_ROOT_ENV] !== undefined)
    return `${RELEASE_STATE_ROOT_ENV} names a release or an outer gate`;
  return null;
}

/**
 * The receipt's own directories, `stitchdevkit` and `stitchdevkit/gate-freshness`, as found
 * before root writes into an owner's home: a level that exists must be a directory of the
 * owner, never a link (root would follow it) and never another account's (the owner could not
 * read through it).
 */
async function refuseForeignLevels(
  directory: string,
  owner: GateFreshnessOwner,
): Promise<void> {
  for (const level of [path.dirname(directory), directory]) {
    const found = await lstatOrNull(level);
    if (found === null) continue;
    if (!found.isDirectory() || found.uid !== owner.uid) {
      throw new Error(
        `gate-freshness-store-not-owners: ${level} is ${found.isSymbolicLink() ? 'a symbolic link' : found.isDirectory() ? `a directory of uid ${found.uid}` : 'not a directory'}, and the receipt belongs to uid ${owner.uid}; remove it or give it to that account`,
      );
    }
  }
}

/** The levels from `top` (created by this call) down to `directory`, in creation order. */
function createdLevels(top: string | undefined, directory: string): string[] {
  if (top === undefined) return [];
  const levels = [top];
  let cursor = top;
  for (const name of path.relative(top, directory).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, name);
    levels.push(cursor);
  }
  return levels;
}

/**
 * Writes `text` as the receipt of `store`: directories `0700`, the receipt `0600`, created with
 * those modes. For a foreign owner every level this call created and the receipt are given to
 * that owner by `lchown`, which never follows a link.
 */
export async function writeGateFreshnessReceipt(
  store: GateFreshnessStore,
  text: string,
): Promise<void> {
  const directory = path.dirname(store.receiptPath);
  const owner = store.foreignOwner;
  if (owner !== null) await refuseForeignLevels(directory, owner);
  const top = await mkdirExactMode(directory, {
    mode: STORE_DIRECTORY_MODE,
    recursive: true,
  });
  if (owner !== null) {
    for (const level of createdLevels(top, directory))
      await lchown(level, owner.uid, owner.gid);
  }
  await writeFileAtomic(store.receiptPath, text, { mode: RECEIPT_MODE });
  if (owner !== null) await lchown(store.receiptPath, owner.uid, owner.gid);
}
