import type { CommandSpec, runFiniteCommand } from 'stitchdevkit';

/** What a stubbed host command was asked, in the shape a test reads: the executable apart from its arguments. */
export interface HostCall {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string | undefined;
  /** The declared environment; `undefined` when the command was asked to inherit the caller's. */
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly signal: AbortSignal | undefined;
  readonly spec: CommandSpec;
}

/** What a stubbed host command answers, as text; the stub encodes it the way the runner returns bytes. */
export interface HostReply {
  readonly exitCode: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly signal?: string | null;
}

/**
 * A `typeof runFiniteCommand` whose answers a test writes as text. Drivers take the runner as
 * a parameter, so a test substitutes this and keeps matching on the executable and arguments.
 */
export function hostCommandStub(
  handler: (call: HostCall) => HostReply | Promise<HostReply>,
): typeof runFiniteCommand {
  return async (spec) => {
    const [command = '', ...args] = spec.argv;
    const reply = await handler({
      command,
      args,
      cwd: spec.cwd,
      env: spec.environment === 'ambient' ? undefined : spec.environment.declared,
      signal: spec.signal,
      spec,
    });
    const encoder = new TextEncoder();
    return {
      exitCode: reply.exitCode,
      signal: reply.signal ?? null,
      descendantsStopped: false,
      stdout: encoder.encode(reply.stdout ?? ''),
      stderr: encoder.encode(reply.stderr ?? ''),
    };
  };
}
