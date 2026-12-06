import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../src/command.ts';
import {
  parseReleaseActorSpec,
  type ReleaseActor,
  StrictReleaseActorSchema,
} from '../../../src/release-actor.ts';

/** Optional agent session metadata read from a session-registry file or `stitchmux whois`. */
export interface MuxSessionActorInfo {
  harness?: string | null;
  model?: string | null;
  address?: string | null;
  title?: string | null;
}

const STITCHMUX_WHOIS_TIMEOUT_MS = 2_000;
const STITCHMUX_WHOIS_MAX_OUTPUT_BYTES = 256 * 1024;

const MuxSessionFileSchema = z
  .object({
    harness: z.string().trim().min(1).max(64).nullable().optional(),
    model: z.string().trim().min(1).max(128).nullable().optional(),
    address: z.string().trim().min(1).max(160).nullable().optional(),
    title: z.string().trim().min(1).max(160).nullable().optional(),
  })
  .loose();

const StitchmuxWhoisAnswerSchema = z
  .object({
    found: z.string(),
    session: z
      .object({
        address: z.string().nullable().optional(),
        provider: z.string().nullable().optional(),
        title: z.string().nullable().optional(),
        model: z.string().nullable().optional(),
      })
      .loose()
      .nullable()
      .optional(),
  })
  .loose();

function nonEmpty(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function clampField(value: string | null | undefined, max: number): string | null {
  const trimmed = nonEmpty(value);
  if (trimmed === null) return null;
  if (trimmed.length <= max) return trimmed;
  return nonEmpty(trimmed.slice(0, max));
}

function mapMuxProviderToHarness(
  provider: string | null | undefined,
  externalHarness: string | null,
): string | null {
  const normalized = nonEmpty(provider)?.toLowerCase();
  if (!normalized) return null;
  if (normalized === 'claude') return 'Claude Code';
  if (normalized === 'codex') return 'Codex';
  if (normalized === 'opencode') return 'OpenCode';
  if (normalized === 'antigravity') return 'Antigravity';
  if (normalized === 'custom') return externalHarness ?? 'custom';
  return clampField(provider, 64);
}

function defaultReadSessionFile(filePath: string): MuxSessionActorInfo | null {
  try {
    const parsed = MuxSessionFileSchema.safeParse(
      JSON.parse(readFileSync(filePath, 'utf8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    // tolerates: unreadable or malformed mux session metadata falls back to other environment signals
    return null;
  }
}

function detectExternalAgent(
  env: Readonly<Record<string, string | undefined>>,
): { harness: string; address: string | null } | null {
  if (nonEmpty(env.ANTIGRAVITY_CONVERSATION_ID) || nonEmpty(env.AGY_CONVERSATION_ID)) {
    return {
      harness: 'Antigravity',
      address:
        nonEmpty(env.ANTIGRAVITY_CONVERSATION_ID) ??
        nonEmpty(env.AGY_CONVERSATION_ID) ??
        null,
    };
  }
  if (nonEmpty(env.CLAUDECODE) || nonEmpty(env.CLAUDE_CODE_ENTRYPOINT)) {
    return {
      harness: 'Claude Code',
      address: nonEmpty(env.CLAUDE_SESSION_ID),
    };
  }
  if (nonEmpty(env.CODEX_THREAD_ID) || nonEmpty(env.CODEX_SANDBOX)) {
    return {
      harness: 'Codex',
      address: nonEmpty(env.CODEX_THREAD_ID),
    };
  }
  if (nonEmpty(env.OPENCODE_SESSION_ID) || nonEmpty(env.OPENCODE)) {
    return {
      harness: 'OpenCode',
      address: nonEmpty(env.OPENCODE_SESSION_ID),
    };
  }
  return null;
}

function resolveActorCore(
  input:
    | {
        explicit?: string | ReleaseActor;
        env?: Readonly<Record<string, string | undefined>>;
        isInteractiveTty?: boolean;
        readSessionFile?: (filePath: string) => MuxSessionActorInfo | null;
      }
    | undefined,
  whoisSession: MuxSessionActorInfo | null,
  preloadedSession?: MuxSessionActorInfo | null,
): ReleaseActor {
  if (input?.explicit !== undefined) {
    return typeof input.explicit === 'string'
      ? parseReleaseActorSpec(input.explicit)
      : StrictReleaseActorSchema.parse(input.explicit);
  }
  const env = input?.env ?? Bun.env;
  const envSpec = nonEmpty(env.DEVKIT_RELEASE_ACTOR);
  if (envSpec !== null) return parseReleaseActorSpec(envSpec);

  const sessionFile = nonEmpty(env.STITCHMUX_SESSION_FILE);
  const session =
    preloadedSession !== undefined
      ? preloadedSession
      : sessionFile === null
        ? null
        : (input?.readSessionFile ?? defaultReadSessionFile)(sessionFile);
  const external = detectExternalAgent(env);
  const hasMuxSignal =
    session !== null ||
    whoisSession !== null ||
    nonEmpty(env.STITCHMUX_HARNESS) !== null ||
    nonEmpty(env.STITCHMUX_SESSION) !== null ||
    nonEmpty(env.STITCHMUX_SESSION_ID) !== null ||
    nonEmpty(env.STITCHMUX_ADDRESS) !== null ||
    nonEmpty(env.DEVKIT_RELEASE_HARNESS) !== null;
  if (hasMuxSignal) {
    const harness =
      clampField(env.DEVKIT_RELEASE_HARNESS, 64) ??
      clampField(env.STITCHMUX_HARNESS, 64) ??
      clampField(session?.harness, 64) ??
      clampField(whoisSession?.harness, 64) ??
      clampField(external?.harness, 64) ??
      'unknown';
    const model =
      clampField(env.DEVKIT_RELEASE_MODEL, 128) ??
      clampField(env.STITCHMUX_MODEL, 128) ??
      clampField(session?.model, 128) ??
      clampField(whoisSession?.model, 128) ??
      null;
    const address =
      clampField(env.DEVKIT_RELEASE_ADDRESS, 160) ??
      clampField(env.STITCHMUX_ADDRESS, 160) ??
      clampField(session?.address, 160) ??
      clampField(whoisSession?.address, 160) ??
      clampField(env.STITCHMUX_SESSION, 160) ??
      clampField(env.STITCHMUX_SESSION_ID, 160) ??
      clampField(external?.address, 160) ??
      null;
    const title =
      clampField(env.DEVKIT_RELEASE_TITLE, 160) ??
      clampField(env.STITCHMUX_TITLE, 160) ??
      clampField(session?.title, 160) ??
      clampField(whoisSession?.title, 160) ??
      null;
    return StrictReleaseActorSchema.parse({
      kind: 'agent',
      harness,
      model,
      address,
      title,
    });
  }

  if (external !== null) {
    return StrictReleaseActorSchema.parse({
      kind: 'agent',
      harness: external.harness,
      model: clampField(env.DEVKIT_RELEASE_MODEL, 128),
      address: clampField(external.address, 160),
      title: clampField(env.DEVKIT_RELEASE_TITLE, 160),
    });
  }

  if (env.GITHUB_ACTIONS === 'true') {
    return StrictReleaseActorSchema.parse({
      kind: 'ci',
      provider: 'github-actions',
      actor: clampField(env.GITHUB_ACTOR, 128),
      workflow: clampField(env.GITHUB_WORKFLOW, 160),
      runId: clampField(env.GITHUB_RUN_ID, 64),
    });
  }

  const interactive =
    input?.isInteractiveTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (interactive) {
    const name =
      clampField(env.DEVKIT_RELEASE_HUMAN, 128) ??
      clampField(env.USER, 128) ??
      clampField(env.LOGNAME, 128);
    if (name !== null) {
      return StrictReleaseActorSchema.parse({ kind: 'human', name });
    }
  }

  return { kind: 'unknown' };
}

/**
 * Query local `stitchmux whois --local --json` for active session identity (including `model`).
 *
 * Returns `null` on missing binary, non-zero exit, timeout, invalid JSON or non-session matches so
 * callers degrade cleanly to environment signals without ever inventing a model name.
 */
async function defaultQueryMuxWhois(input: {
  env: Readonly<Record<string, string | undefined>>;
  useAmbientEnv: boolean;
  externalHarness: string | null;
  timeoutMs: number;
}): Promise<MuxSessionActorInfo | null> {
  const muxSession = nonEmpty(input.env.STITCHMUX_SESSION);
  const muxAddress = nonEmpty(input.env.STITCHMUX_ADDRESS);
  let argv: readonly [string, ...string[]];
  if (muxSession !== null) {
    argv = ['stitchmux', 'whois', '--local', '--json'];
  } else if (muxAddress !== null && !muxAddress.startsWith('-')) {
    argv = ['stitchmux', 'whois', muxAddress, '--local', '--json'];
  } else {
    return null;
  }
  try {
    const result = await runFiniteCommand({
      argv,
      environment: input.useAmbientEnv
        ? ambientEnvironmentWithoutInspector()
        : declaredEnvironment(input.env),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: STITCHMUX_WHOIS_MAX_OUTPUT_BYTES } },
      timeoutMs: input.timeoutMs,
    });
    if (result.exitCode !== 0 || result.signal !== null) return null;
    const raw = commandText(result, 'stdout', { trim: true, invalid: 'replace' });
    if (raw.length === 0) return null;
    const parsed = StitchmuxWhoisAnswerSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.found !== 'session' || !parsed.data.session) {
      return null;
    }
    const { session } = parsed.data;
    return {
      harness: mapMuxProviderToHarness(session.provider, input.externalHarness),
      model: clampField(session.model, 128),
      address: clampField(session.address, 160),
      title: clampField(session.title, 160),
    };
  } catch {
    // tolerates: missing stitchmux binary, timeout, daemon outage or malformed whois JSON degrades to environment signals
    return null;
  }
}

/**
 * Resolve the initiating `ReleaseActor` from an explicit value, environment signals, mux session
 * metadata, CI metadata or interactive TTY state.
 *
 * Unknown fields remain `null` and unidentified environments resolve to `{ kind: 'unknown' }`:
 * a model name is never guessed from harness identity alone.
 */
export function resolveReleaseActor(input?: {
  explicit?: string | ReleaseActor;
  env?: Readonly<Record<string, string | undefined>>;
  isInteractiveTty?: boolean;
  readSessionFile?: (filePath: string) => MuxSessionActorInfo | null;
}): ReleaseActor {
  return resolveActorCore(input, null);
}

/**
 * Resolve the initiating `ReleaseActor`, enriching managed StitchMux sessions via bounded local
 * `stitchmux whois --local --json` when `STITCHMUX_SESSION` or `STITCHMUX_ADDRESS` is set and
 * no explicit `--actor` / `DEVKIT_RELEASE_ACTOR` overrides it.
 */
export async function resolveReleaseActorAsync(input?: {
  explicit?: string | ReleaseActor;
  env?: Readonly<Record<string, string | undefined>>;
  isInteractiveTty?: boolean;
  readSessionFile?: (filePath: string) => MuxSessionActorInfo | null;
  queryMuxWhois?: (
    env: Readonly<Record<string, string | undefined>>,
  ) => Promise<MuxSessionActorInfo | null>;
  whoisTimeoutMs?: number;
}): Promise<ReleaseActor> {
  if (input?.explicit !== undefined) return resolveActorCore(input, null);
  const env = input?.env ?? Bun.env;
  if (nonEmpty(env.DEVKIT_RELEASE_ACTOR) !== null) return resolveActorCore(input, null);

  const sessionFile = nonEmpty(env.STITCHMUX_SESSION_FILE);
  const session =
    sessionFile === null
      ? null
      : (input?.readSessionFile ?? defaultReadSessionFile)(sessionFile);
  const hasWhoisTarget =
    nonEmpty(env.STITCHMUX_SESSION) !== null || nonEmpty(env.STITCHMUX_ADDRESS) !== null;
  const alreadyComplete =
    (nonEmpty(env.DEVKIT_RELEASE_HARNESS) !== null ||
      nonEmpty(env.STITCHMUX_HARNESS) !== null ||
      nonEmpty(session?.harness) !== null) &&
    (nonEmpty(env.DEVKIT_RELEASE_MODEL) !== null ||
      nonEmpty(env.STITCHMUX_MODEL) !== null ||
      nonEmpty(session?.model) !== null) &&
    (nonEmpty(env.DEVKIT_RELEASE_ADDRESS) !== null ||
      nonEmpty(env.STITCHMUX_ADDRESS) !== null ||
      nonEmpty(session?.address) !== null) &&
    (nonEmpty(env.DEVKIT_RELEASE_TITLE) !== null ||
      nonEmpty(env.STITCHMUX_TITLE) !== null ||
      nonEmpty(session?.title) !== null);

  let whoisSession: MuxSessionActorInfo | null = null;
  if (hasWhoisTarget && !alreadyComplete) {
    if (input?.queryMuxWhois) {
      try {
        whoisSession = await input.queryMuxWhois(env);
      } catch {
        // tolerates: injected whois query failure degrades to environment signals
        whoisSession = null;
      }
    } else {
      const external = detectExternalAgent(env);
      whoisSession = await defaultQueryMuxWhois({
        env,
        useAmbientEnv: input?.env === undefined,
        externalHarness: external?.harness ?? null,
        timeoutMs: input?.whoisTimeoutMs ?? STITCHMUX_WHOIS_TIMEOUT_MS,
      });
    }
  }

  return resolveActorCore(input, whoisSession, session);
}
