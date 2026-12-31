import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { applyEdits, type FormattingOptions, modify } from 'jsonc-parser';
import { readTextOrNull } from '../../src/fs-presence.ts';
import { writeProjectFile } from '../../src/project-file.ts';
import { type BiomeProfile, biomeProfilePreset } from './biome-profile.ts';
import { projectBiome, runProjectBiome } from './cli-check-policy.ts';
import {
  type CliCommand,
  type CliContext,
  CliExit,
  describeFailure,
  refuse,
} from './cli-context.ts';
import { runPlugins } from './cli-plugins.ts';
import { runPolicy } from './cli-policy.ts';
import { readJsoncState } from './jsonc.ts';
import { parsePassport, readPassport } from './passport.ts';
import { BiomeProfileSchema } from './passport-rules-schema.ts';
import { PASSPORT_FILE, type Passport } from './passport-schema.ts';
import { connectedConfiguration, objectValue } from './policy-config.ts';
import { type PolicyDeclaration, policyFromDeclaration } from './policy-declaration.ts';

const BIOME_CONFIG = 'biome.json';
const USAGE = 'Usage: devkit quality connect [core|strict]';
const FORMATTING: FormattingOptions = { insertSpaces: true, tabSize: 2, eol: '\n' };

/** A configuration for a repository that has none: what Git ignores is not linted. */
const NEW_CONFIGURATION = `${JSON.stringify(
  { vcs: { enabled: true, clientKind: 'git', useIgnoreFile: true } },
  null,
  2,
)}\n`;

function withValue(text: string, keys: readonly string[], value: unknown): string {
  return applyEdits(
    text,
    modify(text, [...keys], value, { formattingOptions: FORMATTING }),
  );
}

/** The passport with the profile in it, read back by the reader every other command uses. */
async function declareProfile(
  root: string,
  passport: Passport,
  profile: BiomeProfile,
): Promise<PolicyDeclaration> {
  const file = path.join(root, PASSPORT_FILE);
  const current = await readFile(file, 'utf8');
  const text =
    passport.rules?.biomeProfile === profile
      ? current
      : withValue(current, ['rules', 'biomeProfile'], profile);
  const policy = policyFromDeclaration(parsePassport({ text, root }));
  if (policy === null)
    throw new Error(`${PASSPORT_FILE} did not take rules.biomeProfile`);
  if (text !== current) await writeProjectFile(file, text);
  return policy;
}

/** The edited files in the project's own formatting; without Biome they stay as written. */
async function format(context: CliContext, files: readonly string[]): Promise<void> {
  const biome = projectBiome(context.cwd);
  if (biome === null) {
    context.out(
      '! @biomejs/biome is not installed here: add it to devDependencies, the rules run on it',
    );
    return;
  }
  const refused = await runProjectBiome(context.cwd, biome, [
    'format',
    '--write',
    ...files,
  ]);
  if (refused !== null)
    context.out(`! ${files.join(' and ')} were not formatted: ${refused.said}`);
}

async function step(command: CliCommand, context: CliContext): Promise<number> {
  try {
    return await command(context);
  } catch (error) {
    if (error instanceof CliExit) return error.code;
    throw error;
  }
}

/**
 * `connect [core|strict]`: bring `biome.json` to the profile the passport declares, or to the one
 * named here, and declare it. It adds what the profile needs (the preset, every adopted rule, the
 * restricted imports) and leaves the rest of the configuration as the project wrote it. Run again
 * after an update it adds the rules the new version brought; with nothing to add it writes nothing.
 */
export const runConnect: CliCommand = async (context) => {
  const [named, ...rest] = context.paths;
  const original = new Map<string, string | null>();
  const requested = named === undefined ? undefined : BiomeProfileSchema.safeParse(named);
  if (rest.length > 0 || context.options.size > 0 || requested?.success === false)
    return refuse(context, USAGE, 2);
  try {
    for (const file of [PASSPORT_FILE, BIOME_CONFIG])
      original.set(file, await readTextOrNull(path.join(context.cwd, file)));
    const passport = await readPassport(context.cwd);
    if (passport === null)
      return refuse(
        context,
        `${PASSPORT_FILE} is not in ${context.cwd}. Create it with { "schemaVersion": 1, "identity": { "repositoryId": "<owner>/<repository>" }, "rules": { "scan": { "roots": ["src"] } } }, listing the directories with source.`,
        1,
      );
    if (passport.rules?.noBiomeProfile !== undefined)
      return refuse(
        context,
        `${PASSPORT_FILE} declines the rules: rules.noBiomeProfile says "${passport.rules.noBiomeProfile}". Delete it to connect a profile.`,
        1,
      );
    if (
      !existsSync(path.join(context.cwd, BIOME_CONFIG)) &&
      existsSync(path.join(context.cwd, 'biome.jsonc'))
    )
      return refuse(
        context,
        'biome.jsonc is not read by these checks: rename it to biome.json, comments are read there too',
        1,
      );
    const configFile = path.join(context.cwd, BIOME_CONFIG);
    const before = (await readTextOrNull(configFile)) ?? NEW_CONFIGURATION;
    const read = readJsoncState(configFile);
    if (
      read.status === 'malformed' ||
      (read.status === 'ok' && objectValue(read.value) === null)
    )
      return refuse(context, `${BIOME_CONFIG} is not a JSON object: repair it first`, 1);
    const profile = requested?.data ?? passport.rules?.biomeProfile ?? 'strict';
    const declaration = await declareProfile(context.cwd, passport, profile);
    const connected = connectedConfiguration({
      configPath: configFile,
      packageRoot: context.packageRoot,
      declaration,
    });
    let text = before;
    if (connected.extends !== null)
      text = withValue(text, ['extends'], connected.extends);
    if (connected.plugins !== null)
      text = withValue(text, ['plugins'], connected.plugins);
    if (read.status === 'absent' || text !== before)
      await writeProjectFile(configFile, text);
    context.out(
      connected.added.length === 0
        ? `${BIOME_CONFIG} already names ${biomeProfilePreset(profile)} and every rule of it`
        : `added to ${BIOME_CONFIG}: ${connected.added.join(', ')}`,
    );
  } catch (error) {
    if (error instanceof CliExit) throw error;
    return refuse(context, describeFailure(error), 1);
  }
  const plain = { ...context, paths: [], options: new Map<string, string>() };
  const written = await step(runPlugins, plain);
  if (written !== 0) return written;
  const active = await step(runPolicy, { ...plain, options: new Map([['--write', '']]) });
  /* Last, because Biome loads the configuration it formats, the written rules included. */
  const edited: string[] = [];
  for (const [file, text] of original)
    if ((await readTextOrNull(path.join(context.cwd, file))) !== text) edited.push(file);
  if (edited.length > 0) await format(context, edited);
  return active;
};
