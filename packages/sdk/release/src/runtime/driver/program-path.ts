import path from 'node:path';

/** Only a direct script invocation is evidence; flags, inline code and arbitrary arguments are not. */
export function runtimeProgramPath(program: string, argv: readonly string[]): string {
  if (!/^(bun|node|python(?:\d+(?:\.\d+)?)?|bash|sh)$/.test(path.basename(program)))
    return program;
  const argumentsOnly = argv[0] === program ? argv.slice(1) : argv;
  const script =
    path.basename(program) === 'bun' && argumentsOnly[0] === 'run'
      ? argumentsOnly[1]
      : argumentsOnly[0];
  return script && path.isAbsolute(script) ? script : program;
}
