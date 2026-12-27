import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CodedError } from '../../../../src/coded-error.ts';
import { commandText, runFiniteCommand } from '../../../../src/command.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { withRunScratch } from '../../../../src/run-scratch.ts';
import { loadAdjustedTimeoutMs } from '../../node/update/load-budget.ts';

type MacosBundleErrorCode =
  | 'adhoc-signing-forbidden'
  | 'signing-identity-invalid'
  | 'signing-identity-not-found'
  | 'signing-identity-ambiguous'
  | 'codesign-failed'
  | 'codesign-verify-failed'
  | 'bundle-swap-failed'
  | 'bundle-rollback-failed'
  | 'bundle-info-plist-failed'
  | 'lsregister-failed'
  | 'macos-bundle-requires-darwin';

export class MacosBundleError extends CodedError<MacosBundleErrorCode> {
  constructor(
    code: MacosBundleErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(code, `${code}: ${message}`, options);
  }
}

const DEVKIT_SIGNING_IDENTITY_ENV = 'DEVKIT_SIGNING_IDENTITY';

const DEVELOPER_ID_PREFIX = 'Developer ID Application: ';
const DEVELOPER_ID_PATTERN = /^Developer ID Application: .+ \(([A-Z0-9]{10})\)$/;
const SHA1_IDENTITY_PATTERN = /^[0-9A-Fa-f]{40}$/;
const CODESIGN_TIMEOUT_MS = 60_000;
const CODESIGN_TIMEOUT_MAX_MS = 240_000;
const CODESIGN_OUTPUT_MAX_BYTES = 1024 * 1024;

function codesignTimeoutMs(): number {
  return loadAdjustedTimeoutMs(CODESIGN_TIMEOUT_MS, { maxMs: CODESIGN_TIMEOUT_MAX_MS });
}

interface ParsedCodesignDetails {
  identifier: string | null;
  authorities: string[];
  teamIdentifier: string | null;
  cdHash: string | null;
  signature: string | null;
}

type SignedBundleVerification =
  | {
      ok: true;
      identifier: string;
      authority: string;
      teamIdentifier: string;
      cdHash: string;
    }
  | {
      ok: false;
      reason:
        | 'codesign-verify-failed'
        | 'codesign-describe-failed'
        | 'adhoc-signature-forbidden'
        | 'identifier-mismatch'
        | 'authority-not-developer-id'
        | 'authority-mismatch'
        | 'certificate-mismatch'
        | 'team-identifier-missing'
        | 'team-identifier-mismatch'
        | 'cdhash-missing';
      detail: string;
    };

/**
 * Fail-closed validation of a macOS code signing identity.
 * Explicitly refuses empty strings and `'-'` (ad-hoc signing), and requires either
 * a full `Developer ID Application: ... (<TeamID>)` common name or a 40-hex SHA-1 fingerprint.
 */
export function assertValidSigningIdentity(identity: string): string {
  const trimmed = identity.trim();
  if (trimmed === '' || trimmed === '-') {
    throw new MacosBundleError(
      'adhoc-signing-forbidden',
      'ad-hoc or empty signing identity is forbidden; a Developer ID Application certificate is required',
    );
  }
  if (!DEVELOPER_ID_PATTERN.test(trimmed) && !SHA1_IDENTITY_PATTERN.test(trimmed)) {
    throw new MacosBundleError(
      'signing-identity-invalid',
      `signing identity must be a Developer ID Application certificate or 40-hex SHA-1 fingerprint, got "${trimmed}"`,
    );
  }
  return trimmed;
}

/** Extracts unique `Developer ID Application: ...` common names from `security find-identity` output. */
function parseDeveloperIdIdentities(output: string): string[] {
  const identities: string[] = [];
  const seen = new Set<string>();
  for (const line of output.split('\n')) {
    const match = /"(Developer ID Application: [^"]+ \([A-Z0-9]{10}\))"/.exec(line);
    const candidate = match?.[1];
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      identities.push(candidate);
    }
  }
  return identities;
}

/** Resolves and validates an explicitly provided signing identity from input or env, or returns `undefined`. */
export function resolveExplicitSigningIdentity(
  input: { identity?: string; env?: Readonly<Record<string, string | undefined>> } = {},
): string | undefined {
  if (input.identity !== undefined) {
    return assertValidSigningIdentity(input.identity);
  }
  const envValue = (input.env ?? Bun.env)[DEVKIT_SIGNING_IDENTITY_ENV];
  if (envValue !== undefined) {
    return assertValidSigningIdentity(envValue);
  }
  return undefined;
}

/** Resolves the signing identity from explicit input, env override, or keychain discovery. */
export async function discoverSigningIdentity(
  input: {
    identity?: string;
    env?: Readonly<Record<string, string | undefined>>;
    run?: typeof runFiniteCommand;
  } = {},
): Promise<string> {
  const explicit = resolveExplicitSigningIdentity(input);
  if (explicit !== undefined) {
    return explicit;
  }
  const listed = await (input.run ?? runFiniteCommand)({
    argv: ['/usr/bin/security', 'find-identity', '-v', '-p', 'codesigning'],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: CODESIGN_OUTPUT_MAX_BYTES } },
    timeoutMs: codesignTimeoutMs(),
  });
  if (listed.exitCode !== 0) {
    throw new MacosBundleError(
      'signing-identity-not-found',
      `security find-identity failed (exit=${listed.exitCode ?? 'signal'})`,
    );
  }
  const identities = parseDeveloperIdIdentities(
    commandText(listed, 'stdout', { trim: false }),
  );
  if (identities.length === 0) {
    throw new MacosBundleError(
      'signing-identity-not-found',
      'no valid Developer ID Application signing identity found in keychain',
    );
  }
  if (identities.length > 1) {
    throw new MacosBundleError(
      'signing-identity-ambiguous',
      `multiple Developer ID Application identities found (${identities.join(', ')}); pass --signing-identity or set ${DEVKIT_SIGNING_IDENTITY_ENV}`,
    );
  }
  return assertValidSigningIdentity(identities[0] ?? '');
}

/** Parses `codesign -dvvv` display text into structured signature metadata. */
function parseCodesignDetails(display: string): ParsedCodesignDetails {
  let identifier: string | null = null;
  let teamIdentifier: string | null = null;
  let cdHash: string | null = null;
  let signature: string | null = null;
  const authorities: string[] = [];

  for (const rawLine of display.split('\n')) {
    const line = rawLine.trim();
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1).trim();
    if (key === 'Identifier' && identifier === null) identifier = value;
    else if (key === 'Authority' && value.length > 0) authorities.push(value);
    else if (key === 'TeamIdentifier' && teamIdentifier === null) teamIdentifier = value;
    else if (key === 'CDHash' && cdHash === null) cdHash = value;
    else if (key === 'Signature' && signature === null) signature = value;
  }

  return { identifier, authorities, teamIdentifier, cdHash, signature };
}

/**
 * Verifies a signed macOS app bundle strictly:
 * 1. `codesign --verify --strict --verbose=2` exits 0;
 * 2. `codesign -dvvv` reports non-ad-hoc Developer ID Application authority,
 *    a concrete `TeamIdentifier` (not `'not set'`), a `CDHash`, and the exact bundle `Identifier`.
 */
export async function verifySignedBundle(input: {
  bundlePath: string;
  expectedIdentifier: string;
  expectedIdentity?: string;
  run?: typeof runFiniteCommand;
}): Promise<SignedBundleVerification> {
  const run = input.run ?? runFiniteCommand;
  const verified = await run({
    argv: ['/usr/bin/codesign', '--verify', '--strict', '--verbose=2', input.bundlePath],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: CODESIGN_OUTPUT_MAX_BYTES } },
    timeoutMs: codesignTimeoutMs(),
  });
  if (verified.exitCode !== 0) {
    return {
      ok: false,
      reason: 'codesign-verify-failed',
      detail:
        commandText(verified, 'stderr', { trim: true }) ||
        `codesign --verify exited ${verified.exitCode ?? 'signal'}`,
    };
  }

  const described = await run({
    argv: ['/usr/bin/codesign', '-dvvv', input.bundlePath],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: CODESIGN_OUTPUT_MAX_BYTES } },
    timeoutMs: codesignTimeoutMs(),
  });
  if (described.exitCode !== 0) {
    return {
      ok: false,
      reason: 'codesign-describe-failed',
      detail:
        commandText(described, 'stderr', { trim: true }) ||
        `codesign -dvvv exited ${described.exitCode ?? 'signal'}`,
    };
  }

  const display = commandText(described, 'stderr', { trim: false });
  const parsed = parseCodesignDetails(display);

  if (parsed.signature?.toLowerCase() === 'adhoc') {
    return {
      ok: false,
      reason: 'adhoc-signature-forbidden',
      detail: 'bundle carries an ad-hoc signature',
    };
  }
  if (parsed.identifier !== input.expectedIdentifier) {
    return {
      ok: false,
      reason: 'identifier-mismatch',
      detail: `expected Identifier=${input.expectedIdentifier}, observed ${parsed.identifier ?? 'missing'}`,
    };
  }
  const leafAuthority = parsed.authorities[0] ?? null;
  const authorityMatch =
    leafAuthority !== null ? DEVELOPER_ID_PATTERN.exec(leafAuthority) : null;
  const authorityTeamId = authorityMatch?.[1] ?? null;
  if (
    leafAuthority === null ||
    !leafAuthority.startsWith(DEVELOPER_ID_PREFIX) ||
    authorityTeamId === null
  ) {
    return {
      ok: false,
      reason: 'authority-not-developer-id',
      detail: `expected Authority starting with "${DEVELOPER_ID_PREFIX}", observed "${leafAuthority ?? 'missing'}"`,
    };
  }
  if (input.expectedIdentity !== undefined) {
    if (SHA1_IDENTITY_PATTERN.test(input.expectedIdentity)) {
      const observed = await leafCertificateSha1(input.bundlePath, run);
      if (observed !== input.expectedIdentity.toLowerCase()) {
        return {
          ok: false,
          reason: 'certificate-mismatch',
          detail: `expected the signing certificate ${input.expectedIdentity.toLowerCase()}, observed ${observed ?? 'none that could be read'}`,
        };
      }
    } else if (leafAuthority !== input.expectedIdentity) {
      return {
        ok: false,
        reason: 'authority-mismatch',
        detail: `expected Authority=${input.expectedIdentity}, observed ${leafAuthority}`,
      };
    }
  }
  if (
    parsed.teamIdentifier === null ||
    parsed.teamIdentifier === '' ||
    parsed.teamIdentifier.toLowerCase() === 'not set'
  ) {
    return {
      ok: false,
      reason: 'team-identifier-missing',
      detail: `TeamIdentifier is "${parsed.teamIdentifier ?? 'missing'}"`,
    };
  }
  if (authorityTeamId !== parsed.teamIdentifier) {
    return {
      ok: false,
      reason: 'team-identifier-mismatch',
      detail: `Authority TeamID "${authorityTeamId}" does not match TeamIdentifier "${parsed.teamIdentifier}"`,
    };
  }
  if (parsed.cdHash === null || parsed.cdHash === '') {
    return {
      ok: false,
      reason: 'cdhash-missing',
      detail: 'CDHash missing from codesign -dvvv output',
    };
  }

  return {
    ok: true,
    identifier: parsed.identifier,
    authority: leafAuthority,
    teamIdentifier: parsed.teamIdentifier,
    cdHash: parsed.cdHash,
  };
}

/**
 * The SHA-1 of the certificate a bundle was signed with, as `security find-identity` prints it for
 * an identity, or `null` when the signature gives none up.
 *
 * A name is what an identity is called and a fingerprint is which certificate it is: two
 * certificates of one team carry one name, and an identity given as a fingerprint asks for one of
 * them. `codesign -dvvv` prints the name only, so the leaf certificate is taken out of the
 * signature (`--extract-certificates`, file `0` of the chain) and hashed.
 */
async function leafCertificateSha1(
  bundlePath: string,
  run: typeof runFiniteCommand,
): Promise<string | null> {
  return withRunScratch({ prefix: 'devkit-codesign-certificate' }, async (scratch) => {
    const prefix = path.join(scratch.root, 'certificate');
    const extracted = await run({
      argv: ['/usr/bin/codesign', '-d', `--extract-certificates=${prefix}`, bundlePath],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: CODESIGN_OUTPUT_MAX_BYTES } },
      timeoutMs: codesignTimeoutMs(),
    });
    if (extracted.exitCode !== 0) return null;
    const leaf = await readFile(`${prefix}0`).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    return leaf === null ? null : createHash('sha1').update(leaf).digest('hex');
  });
}

/** Signs the staged bundle locally with Developer ID Application, hardened runtime and `--timestamp=none`; refuses ad-hoc. */
export async function signBundle(input: {
  bundlePath: string;
  identity: string;
  identifier: string;
  run?: typeof runFiniteCommand;
}): Promise<void> {
  const validated = assertValidSigningIdentity(input.identity);
  const signed = await (input.run ?? runFiniteCommand)({
    argv: [
      '/usr/bin/codesign',
      '--force',
      '--options',
      'runtime',
      '--timestamp=none',
      '--identifier',
      input.identifier,
      '--sign',
      validated,
      input.bundlePath,
    ],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: CODESIGN_OUTPUT_MAX_BYTES } },
    timeoutMs: codesignTimeoutMs(),
  });
  if (signed.exitCode !== 0) {
    throw new MacosBundleError(
      'codesign-failed',
      commandText(signed, 'stderr', { trim: true }) ||
        `codesign exited ${signed.exitCode ?? 'signal'}`,
    );
  }
}
