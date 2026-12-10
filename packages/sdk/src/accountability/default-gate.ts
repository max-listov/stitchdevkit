import path from 'node:path';
import { BoundedFileReadError, readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { classifyQualityPassportText } from '../doctor-project-checks.ts';
import { unreadableReason } from '../doctor-schema.ts';
import { readPackageScripts } from '../package-scripts.ts';
import {
  CONSUMER_GATE_DECLARATION_PATH,
  type ConsumerGateDeclaration,
  ConsumerGateDeclarationSchema,
  type ConsumerGateStep,
  DEFAULT_GATE_ATTESTATION_PATH,
  QUALITY_CHECK_COMMAND,
} from './schemas.ts';
import { relativeFile } from './support.ts';

/** How a consumer's gate declaration was obtained. */
export type GateDeclarationSource = 'declared' | 'default';

/** The outcome of reading `.devkit/gate.json` alone, without falling back to `package.json`. */
export type DeclaredGateDeclarationRead =
  | {
      readonly status: 'absent';
      readonly root: string;
      readonly gateDeclarationPath: string;
    }
  | {
      readonly status: 'ok';
      readonly root: string;
      readonly gateDeclarationPath: string;
      readonly gate: ConsumerGateDeclaration;
    }
  | {
      readonly status: 'invalid';
      readonly root: string;
      readonly gateDeclarationPath: string;
      readonly reason: string;
      readonly cause?: unknown;
    }
  | {
      readonly status: 'unreadable';
      readonly root: string;
      readonly gateDeclarationPath: string;
      readonly reason: string;
      readonly cause: unknown;
    };

/** The unified result of resolving a consumer's gate from `.devkit/gate.json` or `package.json`. */
export type ResolvedConsumerGateDeclaration =
  | {
      readonly status: 'ok';
      readonly root: string;
      readonly gateDeclarationPath: string;
      readonly gate: ConsumerGateDeclaration;
      readonly declarationSource: GateDeclarationSource;
    }
  | {
      readonly status: 'invalid-declared';
      readonly root: string;
      readonly gateDeclarationPath: string;
      readonly reason: string;
      readonly cause?: unknown;
    }
  | {
      readonly status: 'unreadable-declared';
      readonly root: string;
      readonly gateDeclarationPath: string;
      readonly reason: string;
      readonly cause: unknown;
    }
  | {
      readonly status: 'missing-default-requirements';
      readonly root: string;
      readonly gateDeclarationPath: string;
      readonly missingScripts: readonly string[];
      readonly reason: string;
      readonly cause?: unknown;
    }
  | {
      /** `.passport.json` exists but cannot be read, so whether the gate owes a quality step is unknown. */
      readonly status: 'unreadable-passport';
      readonly root: string;
      readonly gateDeclarationPath: string;
      readonly reason: string;
      readonly cause: unknown;
    };

const REQUIRED_DEFAULT_SCRIPTS: readonly string[] = ['check', 'test'];
const PASSPORT_FILE_PATH = '.passport.json';
const LINT_INVOKES_QUALITY_CHECK =
  /(?:^|[\s;&|(/'"])(?:devkit-quality['"]?\s+check|devkit['"]?\s+quality\s+check)(?=$|[\s;&|)])/u;

function scriptCommand(
  scripts: Readonly<Record<string, string>>,
  name: string,
): string | null {
  const value = scripts[name];
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/** Whether a `package.json` `lint` script already invokes `devkit-quality check`. */
export function lintScriptInvokesQualityCheck(script: string): boolean {
  return LINT_INVOKES_QUALITY_CHECK.test(script);
}

function passportUnreadableReason(cause: unknown): string {
  if (cause instanceof BoundedFileReadError)
    return `${PASSPORT_FILE_PATH} is not a regular file of 1 byte to 1 MiB`;
  const code =
    cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
      ? cause.code
      : null;
  if (code === 'ELOOP')
    return `${PASSPORT_FILE_PATH} is a symbolic link, which is not followed`;
  return `${PASSPORT_FILE_PATH} cannot be read (${unreadableReason(cause)})`;
}

function declaredUnreadableReason(cause: unknown): string {
  if (cause instanceof BoundedFileReadError) {
    return `${CONSUMER_GATE_DECLARATION_PATH} is not a regular file of 1 byte to 1 MiB`;
  }
  const code =
    cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
      ? cause.code
      : null;
  if (code === 'ELOOP') {
    return `${CONSUMER_GATE_DECLARATION_PATH} is a symbolic link, which is not followed`;
  }
  return `${CONSUMER_GATE_DECLARATION_PATH} cannot be read (${unreadableReason(cause)})`;
}

/**
 * Reads and validates `.devkit/gate.json` without following symlinks and without falling back to
 * defaults. Only `ENOENT` returns `'absent'`; symlinks, directories, unreadable files, corrupt
 * JSON, and invalid schemas all fail closed.
 */
export async function readDeclaredGateDeclaration(
  rootInput: string,
): Promise<DeclaredGateDeclarationRead> {
  const root = path.resolve(rootInput);
  const gateDeclarationPath = relativeFile(
    root,
    CONSUMER_GATE_DECLARATION_PATH,
    'gateDeclarationPath',
  );
  let text: string | null;
  try {
    text = await readBoundedRegularFileOrNull(gateDeclarationPath);
  } catch (cause) {
    return {
      status: 'unreadable',
      root,
      gateDeclarationPath,
      reason: declaredUnreadableReason(cause),
      cause,
    };
  }
  if (text === null) {
    return { status: 'absent', root, gateDeclarationPath };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    return {
      status: 'invalid',
      root,
      gateDeclarationPath,
      reason: `${CONSUMER_GATE_DECLARATION_PATH} is not valid JSON (${unreadableReason(cause)})`,
      cause,
    };
  }
  const parsed = ConsumerGateDeclarationSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      status: 'invalid',
      root,
      gateDeclarationPath,
      reason: `${CONSUMER_GATE_DECLARATION_PATH} is not a valid gate declaration: ${parsed.error.message}`,
      cause: parsed.error,
    };
  }
  return { status: 'ok', root, gateDeclarationPath, gate: parsed.data };
}

/** The scripts the default gate needs that `scripts` does not have: `check` and `test`. */
export function missingDefaultGateScripts(
  scripts: Readonly<Record<string, string>>,
): string[] {
  return REQUIRED_DEFAULT_SCRIPTS.filter((name) => scriptCommand(scripts, name) === null);
}

/** Why there is no default gate, for scripts `missingDefaultGateScripts` found missing. */
export function missingDefaultGateScriptsReason(
  missingScripts: readonly string[],
): string {
  return `package.json is missing required default gate script(s): ${missingScripts.join(', ')}; add ${missingScripts.map((name) => `"${name}"`).join(' and ')} to package.json scripts or declare ${CONSUMER_GATE_DECLARATION_PATH}`;
}

/**
 * The deterministic standard wave-based gate of `package.json` scripts that have `check` and
 * `test`, with the quality step when the passport (its text, or `null` without one) declares rules
 * and `lint` does not already run `devkit-quality check`. The one rule an update, a first
 * installation, `devkit-verify --gate` and a site release derive a repository's gates by.
 */
export function defaultGateDeclaration(input: {
  readonly scripts: Readonly<Record<string, string>>;
  readonly passportText: string | null;
}): ConsumerGateDeclaration {
  const requiresQualityPassport =
    input.passportText !== null &&
    !classifyQualityPassportText(input.passportText).minimalIdentityPassport;
  const lintScript = scriptCommand(input.scripts, 'lint');
  const includeQualityStep =
    requiresQualityPassport &&
    !(lintScript !== null && lintScriptInvokesQualityCheck(lintScript));
  const steps: ConsumerGateStep[] = [];
  let wave = 1;

  if (scriptCommand(input.scripts, 'db:generate') !== null) {
    steps.push({ name: 'db-generate', command: 'bun run db:generate', wave });
    wave += 1;
  }

  steps.push({ name: 'check', command: 'bun run check', wave });
  if (scriptCommand(input.scripts, 'lint') !== null) {
    steps.push({ name: 'lint', command: 'bun run lint', wave });
  }
  if (includeQualityStep) {
    steps.push({ name: 'quality', command: QUALITY_CHECK_COMMAND, wave });
  }
  wave += 1;

  steps.push({ name: 'test', command: 'bun run test', wave });
  wave += 1;

  if (scriptCommand(input.scripts, 'build') !== null) {
    steps.push({ name: 'build', command: 'bun run build', wave });
  }

  return ConsumerGateDeclarationSchema.parse({
    schemaVersion: 1,
    steps,
    attestationPath: DEFAULT_GATE_ATTESTATION_PATH,
  });
}

/**
 * Resolves a consumer's gate declaration from `.devkit/gate.json` when present, or derives the
 * standard wave-based gate from `package.json` scripts (and `.passport.json`) when `.devkit/gate.json`
 * is absent (`ENOENT`). Any present but unreadable, symlinked, or invalid `.devkit/gate.json`
 * fails closed without falling back.
 */
export async function resolveConsumerGateDeclaration(
  rootInput: string,
): Promise<ResolvedConsumerGateDeclaration> {
  const declared = await readDeclaredGateDeclaration(rootInput);
  if (declared.status === 'ok') {
    return {
      status: 'ok',
      root: declared.root,
      gateDeclarationPath: declared.gateDeclarationPath,
      gate: declared.gate,
      declarationSource: 'declared',
    };
  }
  if (declared.status === 'invalid') {
    return {
      status: 'invalid-declared',
      root: declared.root,
      gateDeclarationPath: declared.gateDeclarationPath,
      reason: declared.reason,
      ...(declared.cause === undefined ? {} : { cause: declared.cause }),
    };
  }
  if (declared.status === 'unreadable') {
    return {
      status: 'unreadable-declared',
      root: declared.root,
      gateDeclarationPath: declared.gateDeclarationPath,
      reason: declared.reason,
      cause: declared.cause,
    };
  }

  const { root, gateDeclarationPath } = declared;
  const packageScripts = await readPackageScripts(root);
  if (packageScripts.status === 'absent') {
    return {
      status: 'missing-default-requirements',
      root,
      gateDeclarationPath,
      missingScripts: [...REQUIRED_DEFAULT_SCRIPTS],
      reason: `${CONSUMER_GATE_DECLARATION_PATH} is absent and package.json is missing; declare ${CONSUMER_GATE_DECLARATION_PATH} or provide package.json with scripts "check" and "test"`,
    };
  }
  if (packageScripts.status === 'unreadable') {
    return {
      status: 'missing-default-requirements',
      root,
      gateDeclarationPath,
      missingScripts: [],
      reason: `${CONSUMER_GATE_DECLARATION_PATH} is absent and package.json ${packageScripts.reason}; declare ${CONSUMER_GATE_DECLARATION_PATH} or fix package.json`,
    };
  }

  const missingScripts = missingDefaultGateScripts(packageScripts.scripts);
  if (missingScripts.length > 0) {
    return {
      status: 'missing-default-requirements',
      root,
      gateDeclarationPath,
      missingScripts,
      reason: `${CONSUMER_GATE_DECLARATION_PATH} is absent and ${missingDefaultGateScriptsReason(missingScripts)}`,
    };
  }

  const passportPath = relativeFile(root, PASSPORT_FILE_PATH, 'passportPath');
  let passportText: string | null;
  try {
    passportText = await readBoundedRegularFileOrNull(passportPath);
  } catch (cause) {
    return {
      status: 'unreadable-passport',
      root,
      gateDeclarationPath,
      reason: `${CONSUMER_GATE_DECLARATION_PATH} is absent and ${passportUnreadableReason(cause)}, so whether the default gate owes the quality step is unknown; fix ${PASSPORT_FILE_PATH} or declare ${CONSUMER_GATE_DECLARATION_PATH}`,
      cause,
    };
  }
  return {
    status: 'ok',
    root,
    gateDeclarationPath,
    gate: defaultGateDeclaration({ scripts: packageScripts.scripts, passportText }),
    declarationSource: 'default',
  };
}
