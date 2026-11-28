export type LaunchdServiceState = {
  state: string | null;
  /** launchd's own verdict on whether the job could be started: `spawn failed` when it could not. */
  jobState: string | null;
  /** The job's `last exit code` line, as launchd prints it (`78: EX_CONFIG`). */
  lastExitCode: string | null;
  /** The `properties` line; it names `needs LWCR update` for a job whose launch constraint is stale. */
  properties: string | null;
  program: string | null;
  workingDirectory: string | null;
  pid: number | null;
  plist: string | null;
  arguments: string[];
};

/** Complete three-column loaded-job inventory; malformed output provides no absence proof. */
export function parseLaunchdDomainServices(output: string): Array<{
  pid: string;
  exit: string;
  label: string;
}> | null {
  const blocks = [
    ...output.matchAll(/^[\t ]*services = \{[\t ]*$([\s\S]*?)^[\t ]*\}[\t ]*$/gm),
  ];
  if (blocks.length !== 1) return null;
  const block = blocks[0]?.[1];
  if (block === undefined) return null;
  const services = [];
  for (const line of block.split('\n')) {
    if (!line.trim()) continue;
    const columns = line.trim().split(/\s+/);
    const [pid, exit, label] = columns;
    if (columns.length !== 3 || !pid || !exit || !label) return null;
    services.push({ pid, exit, label });
  }
  return services;
}

function braceDepthChange(line: string): number {
  let change = 0;
  let quoted = false;
  let escaped = false;
  for (const character of line) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && character === '\\') {
      escaped = true;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && character === '{') change += 1;
    if (!quoted && character === '}') change -= 1;
  }
  return change;
}

/** Only job-level fields count; nested coalition state is not service evidence. */
export function parseLaunchdServiceState(output: string): LaunchdServiceState {
  const values = new Map<string, string>();
  const args: string[] = [];
  let depth = 0;
  let argumentsDepth: number | null = null;
  for (const line of output.split('\n')) {
    if (depth === 0 || depth === 1) {
      const match =
        /^\s*(state|job state|last exit code|properties|program|working directory|pid|path)\s*=\s*(.*?)\s*$/u.exec(
          line,
        );
      const key = match?.[1];
      const value = match?.[2];
      if (key && value) values.set(key, value.replace(/^"|"$/gu, ''));
      if (/^\s*arguments\s*=\s*\{\s*$/u.test(line)) argumentsDepth = depth + 1;
    } else if (depth === argumentsDepth && line.trim() !== '}') {
      args.push(line.trim().replace(/^"|"$/gu, ''));
    }
    depth += braceDepthChange(line);
    if (argumentsDepth !== null && depth < argumentsDepth) argumentsDepth = null;
  }
  const parsedPid = Number(values.get('pid'));
  return {
    state: values.get('state') ?? null,
    jobState: values.get('job state') ?? null,
    lastExitCode: values.get('last exit code') ?? null,
    properties: values.get('properties') ?? null,
    program: values.get('program') ?? null,
    workingDirectory: values.get('working directory') ?? null,
    pid: Number.isSafeInteger(parsedPid) && parsedPid > 0 ? parsedPid : null,
    plist: values.get('path') ?? null,
    arguments: args,
  };
}
