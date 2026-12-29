import path from 'node:path';
import { z } from 'zod';
import { HttpProbeHeadersSchema } from '../contract/boot-probe.ts';
import type { DevStandRole } from './contract.ts';

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Where the supervisor of a role finds its settings; the program it starts does not see them. */
export const RELOAD_SETTINGS_ENVIRONMENT = 'DEVKIT_DEV_STAND_RELOAD';
/** The supervisor in the DevKit the repository of the stand has installed. */
const SUPERVISOR = 'node_modules/stitchdevkit/release/src/dev-stand/reload-cli.js';
/**
 * The supervisor reads neither `.env` nor `bunfig.toml` of the role: a value it had read at its start would win
 * over the file edited since. Each copy of the program reads both by itself.
 */
const SUPERVISOR_OPTIONS = ['--no-env-file', '--config=/dev/null'];
/** The part of the stop time the program has; the rest is for its supervisor to end after it. */
const PROGRAM_STOP_SHARE = 0.9;

const WatchedPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !/[\0\r\n\\*?[\]]/.test(value) &&
      !path.posix.isAbsolute(value) &&
      path.posix.normalize(value) === value &&
      !value.split('/').includes('..') &&
      !value.endsWith('/'),
    'must be a canonical path inside the repository, without globs',
  );

/** What of a reload a project says where the port of the role is known otherwise (`defineApp`). */
export const ReloadSourcesSchema = z.strictObject({
  /** Directories and files, relative to the repository, whose change starts a new copy of the program. */
  watch: z.array(WatchedPathSchema).min(1).max(64),
  /** How long the sources stay unchanged before a new copy starts. */
  quietMs: z.number().int().min(100).max(60_000).default(1_000),
});

/**
 * The role answers while its code is edited: DevKit holds its port, starts a new copy of the program beside the
 * one that serves, and passes requests to it once it is ready. Two copies run for the time of a start.
 */
export const DevStandReloadSchema = ReloadSourcesSchema.extend({
  /** The variable the program takes its port from: each copy is given one of its own. */
  portVariable: z.string().regex(ENVIRONMENT_NAME, 'must be an environment name'),
});

/** What the supervisor of a role is told. */
export const ReloadSettingsSchema = z.strictObject({
  watch: z.array(z.string().min(1)).min(1),
  quietMs: z.number().int().positive(),
  portVariable: z.string().min(1),
  readiness: z.strictObject({
    url: z.url(),
    timeoutMs: z.number().int().positive(),
    headers: HttpProbeHeadersSchema.optional(),
  }),
  stopTimeoutMs: z.number().int().positive(),
});
export type ReloadSettings = z.infer<typeof ReloadSettingsSchema>;

const RELOADS_ITSELF = new Set(['--watch', '--hot']);

/** What a role that reloads has to declare beside it, and what it cannot have. */
export function reloadIssues(
  roles: readonly DevStandRole[],
): { path: (string | number)[]; message: string }[] {
  return roles.flatMap((role, index) => {
    if (role.reload === undefined) return [];
    const issue = (field: string, message: string) => ({
      path: ['roles', index, field],
      message: `role "${role.id}" reloads and ${message}`,
    });
    const { command } = role;
    return [
      ...(role.readiness === undefined
        ? [
            issue(
              'readiness',
              'declares no readiness: nothing says when a new copy may serve',
            ),
          ]
        : []),
      ...(role.readiness !== undefined && new URL(role.readiness.url).port === ''
        ? [issue('readiness', 'names no port in its readiness address')]
        : []),
      ...(path.posix.basename(command.executable) === 'bun'
        ? []
        : [issue('command', 'is not started with bun, which runs its supervisor')]),
      ...(command.args.some((arg) => RELOADS_ITSELF.has(arg))
        ? [
            issue(
              'command',
              'has --watch or --hot: the program would restart itself in its port',
            ),
          ]
        : []),
      ...(['run', 'x'].includes(command.args[0] ?? '')
        ? [
            issue(
              'command',
              'starts a package script or a tool of a package; name the program, since those may watch by themselves',
            ),
          ]
        : []),
      ...(['job', 'schedule', 'handshake'] as const).flatMap((field) =>
        role[field] === undefined
          ? []
          : [issue(field, `declares ${field}: it has no port to keep`)],
      ),
    ];
  });
}

/** The arguments and the environment a role is started with: its own, or those of its supervisor. */
export function startOf(
  role: DevStandRole,
  repoRoot: string,
): { args: readonly string[]; environment: Readonly<Record<string, string>> } {
  const environment = role.environment ?? {};
  if (role.reload === undefined || role.readiness === undefined)
    return { args: role.command.args, environment };
  const { watch, quietMs, portVariable } = role.reload;
  const { url, timeoutMs, headers } = role.readiness;
  const settings: ReloadSettings = {
    watch: watch.map((each) => path.posix.join(repoRoot, each)),
    quietMs,
    portVariable,
    readiness: { url, timeoutMs, ...(headers === undefined ? {} : { headers }) },
    stopTimeoutMs: Math.ceil(role.stopTimeoutMs * PROGRAM_STOP_SHARE),
  };
  return {
    args: [
      ...SUPERVISOR_OPTIONS,
      path.posix.join(repoRoot, SUPERVISOR),
      ...role.command.args,
    ],
    environment: {
      ...environment,
      [RELOAD_SETTINGS_ENVIRONMENT]: JSON.stringify(settings),
    },
  };
}
