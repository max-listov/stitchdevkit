import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  parseReleaseActorSpec,
  type ReleaseActor,
  ReleaseActorSchema,
} from '../../../src/release-actor.ts';

/** Optional agent session metadata read from a session-registry file when exposed in the environment. */
export interface MuxSessionActorInfo {
  harness?: string | null;
  model?: string | null;
  address?: string | null;
  title?: string | null;
}

const MuxSessionFileSchema = z
  .object({
    harness: z.string().trim().min(1).max(64).nullable().optional(),
    model: z.string().trim().min(1).max(128).nullable().optional(),
    address: z.string().trim().min(1).max(160).nullable().optional(),
    title: z.string().trim().min(1).max(160).nullable().optional(),
  })
  .loose();

function nonEmpty(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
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
  if (input?.explicit !== undefined) {
    return typeof input.explicit === 'string'
      ? parseReleaseActorSpec(input.explicit)
      : ReleaseActorSchema.parse(input.explicit);
  }
  const env = input?.env ?? Bun.env;
  const envSpec = nonEmpty(env.DEVKIT_RELEASE_ACTOR);
  if (envSpec !== null) return parseReleaseActorSpec(envSpec);

  const sessionFile = nonEmpty(env.STITCHMUX_SESSION_FILE);
  const session =
    sessionFile === null
      ? null
      : (input?.readSessionFile ?? defaultReadSessionFile)(sessionFile);
  const external = detectExternalAgent(env);
  const hasMuxSignal =
    session !== null ||
    nonEmpty(env.STITCHMUX_HARNESS) !== null ||
    nonEmpty(env.STITCHMUX_SESSION) !== null ||
    nonEmpty(env.STITCHMUX_SESSION_ID) !== null ||
    nonEmpty(env.STITCHMUX_ADDRESS) !== null ||
    nonEmpty(env.DEVKIT_RELEASE_HARNESS) !== null;
  if (hasMuxSignal) {
    const harness =
      nonEmpty(env.DEVKIT_RELEASE_HARNESS) ??
      nonEmpty(env.STITCHMUX_HARNESS) ??
      nonEmpty(session?.harness) ??
      external?.harness ??
      'unknown';
    const model =
      nonEmpty(env.DEVKIT_RELEASE_MODEL) ??
      nonEmpty(env.STITCHMUX_MODEL) ??
      nonEmpty(session?.model) ??
      null;
    const address =
      nonEmpty(env.DEVKIT_RELEASE_ADDRESS) ??
      nonEmpty(env.STITCHMUX_ADDRESS) ??
      nonEmpty(session?.address) ??
      nonEmpty(env.STITCHMUX_SESSION) ??
      nonEmpty(env.STITCHMUX_SESSION_ID) ??
      external?.address ??
      null;
    const title =
      nonEmpty(env.DEVKIT_RELEASE_TITLE) ??
      nonEmpty(env.STITCHMUX_TITLE) ??
      nonEmpty(session?.title) ??
      null;
    return ReleaseActorSchema.parse({
      kind: 'agent',
      harness,
      model,
      address,
      title,
    });
  }

  if (external !== null) {
    return ReleaseActorSchema.parse({
      kind: 'agent',
      harness: external.harness,
      model: nonEmpty(env.DEVKIT_RELEASE_MODEL),
      address: external.address,
      title: nonEmpty(env.DEVKIT_RELEASE_TITLE),
    });
  }

  if (env.GITHUB_ACTIONS === 'true') {
    return ReleaseActorSchema.parse({
      kind: 'ci',
      provider: 'github-actions',
      actor: nonEmpty(env.GITHUB_ACTOR),
      workflow: nonEmpty(env.GITHUB_WORKFLOW),
      runId: nonEmpty(env.GITHUB_RUN_ID),
    });
  }

  const interactive =
    input?.isInteractiveTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (interactive) {
    const name =
      nonEmpty(env.DEVKIT_RELEASE_HUMAN) ?? nonEmpty(env.USER) ?? nonEmpty(env.LOGNAME);
    if (name !== null) {
      return ReleaseActorSchema.parse({ kind: 'human', name });
    }
  }

  return { kind: 'unknown' };
}
