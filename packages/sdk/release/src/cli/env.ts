import path from 'node:path';
import { resolveAppForEnvironment } from '../app/app-environments.ts';
import { isStaticSite } from '../app/app-schemas.ts';
import { AppDeclarationSchema } from '../app/define-app.ts';
import {
  type DeclaredEnvironment,
  readDeclaredEnvironment,
} from '../contract/declared-environment.ts';
import {
  namesDeclaredForPrivateFile,
  namesRequiredOfPrivateFile,
} from '../contract/declared-environment-values.ts';
import { deploymentSuppliedEnvironmentNames } from '../contract/deployment-environment-names.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { readThisNodeDeploymentFacts } from '../deployment/node-facts.ts';
import { STAGE_OUTPUT_MAX_BYTES } from '../engine/command.ts';
import type { ReleaseProjectDeclaration } from '../release/project-declaration.ts';
import {
  deploymentIdentityOf,
  type ReleaseNodeBindingContext,
  readDeploymentBinding,
} from '../release/project-node-binding.ts';
import { askDeploymentNode, type NodeAsk } from '../transports/node-ask.ts';
import {
  DEVKIT_ENV_USAGE,
  type DeploymentEnvKeysRead,
  DeploymentEnvKeysReadSchema,
  DevkitEnvDiffOutputSchema,
  type DevkitEnvListOutput,
  DevkitEnvListOutputSchema,
  DevkitEnvSetOutputSchema,
  DevkitEnvUnsetOutputSchema,
  formatEnvHuman,
} from './env-contract.ts';
import {
  parseDotenvDocument,
  parseEnvAssignment,
  parseEnvKeyName,
  readEnvFileKeys,
  readEnvironmentDocument,
  readExistingEnvEntries,
  writeEnvFileAtomic,
} from './env-file.ts';

export interface EnvProjectContext {
  readonly projectRoot: string;
  readonly project: RepositoryReleaseProject;
  readonly declaredSecrets?: readonly string[];
  readonly declaredPlain?: readonly string[];
}

/**
 * The names the release declaration itself requires (`environmentNames.required`, `app.env.secret`)
 * and the plain names it sets on processes. They are the list of a project without a project
 * declaration (`declaredEnvNamesOf`).
 */
export function extractDeclaredEnvNames(
  declaration: ReleaseProjectDeclaration,
  project: RepositoryReleaseProject,
): { declaredSecrets: string[]; declaredPlain: string[] } {
  const secretSet = new Set<string>(project.environmentNames?.required ?? []);
  const plainSet = new Set<string>();
  const parsedApp = AppDeclarationSchema.safeParse(declaration.default);
  if (parsedApp.success) {
    let resolvedApp = parsedApp.data;
    try {
      const targetEnv = resolveReleaseObservationIdentity(project)?.environment;
      resolvedApp = resolveAppForEnvironment(parsedApp.data, targetEnv).app;
    } catch {
      // tolerates: when environment cannot be resolved directly, fall back to base declaration env.
    }
    if (resolvedApp.env) {
      for (const key of resolvedApp.env.secret) secretSet.add(key);
      for (const key of Object.keys(resolvedApp.env.plain)) plainSet.add(key);
    }
    for (const role of Object.values(resolvedApp.roles)) {
      if (!isStaticSite(role))
        for (const key of Object.keys(role.env ?? {})) plainSet.add(key);
    }
  }
  const roles = declaration.managedApplicationRelease?.declaration.roles ?? [];
  for (const role of roles) {
    for (const key of Object.keys(role.environment ?? {})) plainSet.add(key);
  }
  return {
    declaredSecrets: [...secretSet].sort(),
    declaredPlain: [...plainSet].sort(),
  };
}

/**
 * The names a deployment's private file must hold (`declaredSecrets`) and may hold
 * (`declaredPlain`), from the project declaration's `env.variables` when the project has one: the
 * required variables and the optional ones, less every name the deployment supplies itself. A
 * project without a declaration keeps the release declaration's own names
 * (`extractDeclaredEnvNames`).
 */
export async function declaredEnvNamesOf(
  declaration: ReleaseProjectDeclaration,
  project: RepositoryReleaseProject,
  projectRoot: string,
): Promise<{
  declaredSecrets: string[];
  declaredPlain: string[];
  declared: DeclaredEnvironment | null;
}> {
  const own = extractDeclaredEnvNames(declaration, project);
  const declared = await readDeclaredEnvironment(projectRoot);
  if (!declared) return { ...own, declared: null };
  const supplied = deploymentSuppliedEnvironmentNames(project, {
    listenerVariables: declared.listenerVariables,
  });
  const required = namesRequiredOfPrivateFile(declared, supplied);
  const requiredSet = new Set(required);
  return {
    declaredSecrets: [...required].sort(),
    declaredPlain: [
      ...new Set([
        ...namesDeclaredForPrivateFile(declared, supplied).filter(
          (name) => !requiredSet.has(name),
        ),
        ...own.declaredPlain,
      ]),
    ].sort(),
    declared,
  };
}

export async function askNodeDeploymentEnvKeys(input: {
  readonly identity: ReleaseObservationIdentity;
  readonly environmentLink: string;
  readonly node: NodeAsk;
  readonly cwd: string;
  readonly ssh?: string;
}): Promise<DeploymentEnvKeysRead> {
  return askDeploymentNode({
    argv: [
      'apps',
      'deployment-env-keys',
      input.identity.projectId,
      input.identity.deploymentId,
      input.identity.environment,
      '--environmentLink',
      input.environmentLink,
      '--json',
    ],
    node: input.node,
    cwd: input.cwd,
    ...(input.ssh ? { ssh: input.ssh } : {}),
    schema: DeploymentEnvKeysReadSchema,
    maxBytes: STAGE_OUTPUT_MAX_BYTES,
  });
}

function declaredKeysOf(context?: EnvProjectContext): {
  declaredSecrets: string[];
  declaredPlain: string[];
} {
  if (!context) return { declaredSecrets: [], declaredPlain: [] };
  return {
    declaredSecrets: [
      ...new Set(
        context.declaredSecrets ?? context.project.environmentNames?.required ?? [],
      ),
    ].sort(),
    declaredPlain: [...new Set(context.declaredPlain ?? [])].sort(),
  };
}

interface ParsedEnvFlags {
  readonly subcommand: 'list' | 'set' | 'unset' | 'diff' | 'help';
  readonly file?: string;
  readonly nodeFile?: string;
  readonly fromFile?: string;
  readonly stdin: boolean;
  readonly local: boolean;
  readonly json: boolean;
  readonly positionals: string[];
}

function parseEnvArgs(args: readonly string[]): ParsedEnvFlags {
  const [sub, ...rest] = args;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    return {
      subcommand: 'help',
      stdin: false,
      local: false,
      json: false,
      positionals: [],
    };
  }
  if (sub !== 'list' && sub !== 'set' && sub !== 'unset' && sub !== 'diff') {
    throw new Error(
      `env-unknown-subcommand: unknown env subcommand "${sub}" (expected list, set, unset, or diff)`,
    );
  }
  let file: string | undefined;
  let nodeFile: string | undefined;
  let fromFile: string | undefined;
  let stdin = false;
  let local = false;
  let json = false;
  const positionals: string[] = [];

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === undefined) continue;
    if (token === '--help' || token === '-h') {
      return {
        subcommand: 'help',
        stdin: false,
        local: false,
        json: false,
        positionals: [],
      };
    }
    if (token === '--json') {
      json = true;
    } else if (token === '--local') {
      local = true;
    } else if (token === '--stdin') {
      stdin = true;
    } else if (token === '--file') {
      const value = rest[index + 1];
      if (!value || value.startsWith('-'))
        throw new Error('env-args-invalid: --file requires a path');
      file = value;
      index += 1;
    } else if (token === '--node-file') {
      const value = rest[index + 1];
      if (!value || value.startsWith('-'))
        throw new Error('env-args-invalid: --node-file requires a path');
      nodeFile = value;
      index += 1;
    } else if (token === '--from-file') {
      const value = rest[index + 1];
      if (!value || value.startsWith('-'))
        throw new Error('env-args-invalid: --from-file requires a path');
      fromFile = value;
      index += 1;
    } else if (token.startsWith('-')) {
      throw new Error(`env-args-invalid: unknown option ${token}`);
    } else {
      positionals.push(token);
    }
  }
  return {
    subcommand: sub,
    ...(file !== undefined ? { file } : {}),
    ...(nodeFile !== undefined ? { nodeFile } : {}),
    ...(fromFile !== undefined ? { fromFile } : {}),
    stdin,
    local,
    json,
    positionals,
  };
}

async function resolveTargetEnvFile(input: {
  readonly cwd: string;
  readonly explicitFile?: string;
  readonly projectContext?: EnvProjectContext;
  readonly node?: ReleaseNodeBindingContext;
}): Promise<string> {
  if (input.explicitFile) return path.resolve(input.cwd, input.explicitFile);
  if (input.projectContext) {
    const project = input.projectContext.project;
    if ('environmentFile' in project && typeof project.environmentFile === 'string') {
      return path.resolve(project.environmentFile);
    }
    const identity = resolveReleaseObservationIdentity(project);
    if (identity) {
      const facts = await readThisNodeDeploymentFacts({
        identity,
        environmentLink: project.environmentLink,
        ...(input.node?.targetRoot !== undefined
          ? { targetRoot: input.node.targetRoot }
          : {}),
      });
      return path.resolve(facts.facts.environmentFile);
    }
  }
  throw new Error(
    'env-target-missing: specify --file <path> or run inside a project with a bound node profile',
  );
}

async function readNodeEnvKeys(input: {
  readonly cwd: string;
  readonly explicitNodeFile?: string;
  readonly explicitFile?: string;
  readonly local: boolean;
  readonly projectContext?: EnvProjectContext;
  readonly node?: ReleaseNodeBindingContext;
  readonly askEnvKeys?: typeof askNodeDeploymentEnvKeys;
}): Promise<{
  source: 'file' | 'node-local' | 'node-ssh';
  target: string;
  keys: string[];
}> {
  const filePath =
    input.explicitNodeFile ?? (input.projectContext ? undefined : input.explicitFile);
  if (filePath) {
    const resolved = path.resolve(input.cwd, filePath);
    const read = await readEnvFileKeys(resolved);
    return { source: 'file', target: resolved, keys: read.keys };
  }
  if (!input.projectContext) {
    throw new Error(
      'env-target-missing: specify --node-file <path> (or --file <path>) or run inside a declared project',
    );
  }
  const project = input.projectContext.project;
  if (
    input.local ||
    ('environmentFile' in project && typeof project.environmentFile === 'string')
  ) {
    const targetFile = await resolveTargetEnvFile({
      cwd: input.cwd,
      projectContext: input.projectContext,
      node: input.node,
    });
    const read = await readEnvFileKeys(targetFile);
    return { source: 'node-local', target: targetFile, keys: read.keys };
  }
  const identity = deploymentIdentityOf(project);
  const binding = await readDeploymentBinding(identity, input.node ?? {});
  const nodeAsk: NodeAsk = {
    mode: 'ssh',
    sshHost: binding.node,
    ...(project.sshAgent ? { sshAgent: project.sshAgent } : {}),
  };
  const answer = await (input.askEnvKeys ?? askNodeDeploymentEnvKeys)({
    identity,
    environmentLink: project.environmentLink,
    node: nodeAsk,
    cwd: input.projectContext.projectRoot,
  });
  return { source: 'node-ssh', target: binding.node, keys: [...answer.keys].sort() };
}

async function readStdinText(reader?: () => Promise<string>): Promise<string> {
  if (reader) return reader();
  return new Response(Bun.stdin.stream()).text();
}

/** Run `devkit env <list|set|unset|diff>` without ever printing secret values. */
export async function runDevkitEnvCommand(input: {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly projectContext?: EnvProjectContext;
  readonly node?: ReleaseNodeBindingContext;
  readonly askEnvKeys?: typeof askNodeDeploymentEnvKeys;
  readonly readStdin?: () => Promise<string>;
  readonly write?: (line: string) => void;
}): Promise<number> {
  const write = input.write ?? console.log;
  const parsed = parseEnvArgs(input.args);
  if (parsed.subcommand === 'help') {
    write(DEVKIT_ENV_USAGE);
    return 0;
  }

  const { declaredSecrets, declaredPlain } = declaredKeysOf(input.projectContext);

  if (parsed.subcommand === 'list') {
    let source: DevkitEnvListOutput['source'] = 'declaration-only';
    let target = input.projectContext?.project.id ?? path.resolve(input.cwd);
    let keys: string[] = [];

    if (parsed.file) {
      const resolved = path.resolve(input.cwd, parsed.file);
      const read = await readEnvFileKeys(resolved);
      source = 'file';
      target = resolved;
      keys = read.keys;
    } else if (input.projectContext) {
      try {
        const nodeRead = await readNodeEnvKeys({
          cwd: input.cwd,
          local: parsed.local,
          projectContext: input.projectContext,
          node: input.node,
          askEnvKeys: input.askEnvKeys,
        });
        source = nodeRead.source;
        target = nodeRead.target;
        keys = nodeRead.keys;
      } catch {
        // tolerates: no bound node yet; report declared key names alone.
        source = 'declaration-only';
        keys = [...new Set([...declaredSecrets, ...declaredPlain])].sort();
      }
    } else {
      const localDotenv = path.resolve(input.cwd, '.env');
      const read = await readEnvFileKeys(localDotenv);
      source = 'file';
      target = localDotenv;
      keys = read.keys;
    }

    const result = DevkitEnvListOutputSchema.parse({
      schema: 'devkit-env-list/v1',
      source,
      target,
      declaredSecrets,
      declaredPlain,
      keys,
    });
    write(parsed.json ? JSON.stringify(result, null, 2) : formatEnvHuman(result));
    return 0;
  }

  if (parsed.subcommand === 'set') {
    const targetFile = await resolveTargetEnvFile({
      cwd: input.cwd,
      explicitFile: parsed.file,
      projectContext: input.projectContext,
      node: input.node,
    });
    const updates: Record<string, string> = {};
    if (parsed.fromFile) {
      Object.assign(
        updates,
        readEnvironmentDocument(path.resolve(input.cwd, parsed.fromFile)),
      );
    }
    if (parsed.stdin) {
      const rawStdin = await readStdinText(input.readStdin);
      if (parsed.positionals.length === 1 && !parsed.positionals[0]?.includes('=')) {
        const key = parseEnvKeyName(parsed.positionals[0] ?? '');
        updates[key] = rawStdin.replace(/\r?\n$/u, '');
      } else if (parsed.positionals.length === 0) {
        Object.assign(updates, await parseDotenvDocument(rawStdin, '<stdin>'));
      } else {
        throw new Error(
          'env-args-invalid: --stdin takes either one KEY or no positional arguments for dotenv stdin',
        );
      }
    } else {
      for (const token of parsed.positionals) {
        const [key, value] = parseEnvAssignment(token);
        updates[key] = value;
      }
    }
    const keysToSet = Object.keys(updates).sort();
    if (keysToSet.length === 0) {
      throw new Error(
        'env-args-invalid: provide KEY=VALUE, KEY --stdin, --stdin, or --from-file <path>',
      );
    }

    const existing = await readExistingEnvEntries(targetFile);
    const addedKeys: string[] = [];
    const updatedKeys: string[] = [];
    for (const key of keysToSet) {
      if (Object.hasOwn(existing, key)) updatedKeys.push(key);
      else addedKeys.push(key);
      existing[key] = updates[key] ?? '';
    }
    await writeEnvFileAtomic(targetFile, existing);

    const result = DevkitEnvSetOutputSchema.parse({
      schema: 'devkit-env-set/v1',
      target: targetFile,
      mode: '0600',
      updatedKeys,
      addedKeys,
      totalKeys: Object.keys(existing).length,
    });
    write(parsed.json ? JSON.stringify(result, null, 2) : formatEnvHuman(result));
    return 0;
  }

  if (parsed.subcommand === 'unset') {
    if (parsed.positionals.length === 0) {
      throw new Error('env-args-invalid: unset requires at least one KEY name');
    }
    const keysToRemove = [...new Set(parsed.positionals.map(parseEnvKeyName))].sort();
    const targetFile = await resolveTargetEnvFile({
      cwd: input.cwd,
      explicitFile: parsed.file,
      projectContext: input.projectContext,
      node: input.node,
    });
    const existing = await readExistingEnvEntries(targetFile);
    const removedKeys: string[] = [];
    const absentKeys: string[] = [];
    for (const key of keysToRemove) {
      if (Object.hasOwn(existing, key)) {
        delete existing[key];
        removedKeys.push(key);
      } else {
        absentKeys.push(key);
      }
    }
    await writeEnvFileAtomic(targetFile, existing);

    const result = DevkitEnvUnsetOutputSchema.parse({
      schema: 'devkit-env-unset/v1',
      target: targetFile,
      mode: '0600',
      removedKeys,
      absentKeys,
      totalKeys: Object.keys(existing).length,
    });
    write(parsed.json ? JSON.stringify(result, null, 2) : formatEnvHuman(result));
    return 0;
  }

  // diff
  const expectedSet = new Set<string>(declaredSecrets);
  if (parsed.file) {
    const localRead = await readEnvFileKeys(path.resolve(input.cwd, parsed.file));
    for (const key of localRead.keys) expectedSet.add(key);
  } else if (input.projectContext && declaredSecrets.length === 0) {
    const localDotenv = path.join(input.projectContext.projectRoot, '.env');
    const localRead = await readEnvFileKeys(localDotenv);
    for (const key of localRead.keys) expectedSet.add(key);
  }

  const nodeRead = await readNodeEnvKeys({
    cwd: input.cwd,
    explicitNodeFile: parsed.nodeFile,
    explicitFile: parsed.nodeFile ? undefined : parsed.file,
    local: parsed.local,
    projectContext: input.projectContext,
    node: input.node,
    askEnvKeys: input.askEnvKeys,
  });
  const nodeSet = new Set(nodeRead.keys);

  const present = [...expectedSet].filter((key) => nodeSet.has(key)).sort();
  const missingOnNode = [...expectedSet].filter((key) => !nodeSet.has(key)).sort();
  const extraOnNode = [...nodeSet].filter((key) => !expectedSet.has(key)).sort();
  const inSync = missingOnNode.length === 0 && extraOnNode.length === 0;

  const result = DevkitEnvDiffOutputSchema.parse({
    schema: 'devkit-env-diff/v1',
    target: nodeRead.target,
    source: nodeRead.source,
    present,
    missingOnNode,
    extraOnNode,
    inSync,
  });
  write(parsed.json ? JSON.stringify(result, null, 2) : formatEnvHuman(result));
  return missingOnNode.length === 0 ? 0 : 1;
}
