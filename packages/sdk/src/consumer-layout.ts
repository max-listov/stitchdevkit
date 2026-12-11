import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  missingDefaultGateScripts,
  readDeclaredGateDeclaration,
} from './accountability/default-gate.ts';
import { isMissing, readdirOrEmpty } from './fs-presence.ts';
import {
  RELEASE_RUNNER_PATH,
  resolveReleaseProjectModule,
} from './release-project-modules.ts';
import { codeWithoutComments } from './source-comments.ts';

/**
 * Layout conventions a consumer follows so one instruction fits every consumer.
 *
 * These are not correctness rules — a consumer that ignores them still
 * releases. They exist because tooling and instructions are written once for
 * the fleet: a declaration kept as code cannot be read without executing it, a
 * command that exists only inside a gate cannot be run locally the same way,
 * and a script under a different name makes every instruction repository
 * specific.
 */

const CANONICAL_RELEASE_SCRIPTS: readonly string[] = [
  'quality:check',
  'gate',
  'release:check',
  'deploy',
];
/** The check of a project whose release tooling is a package of its own with its runner file. */
const CANONICAL_RELEASE_CHECK = `bun run release:prepare && bun ${RELEASE_RUNNER_PATH} check`;
/** The check of a project that keeps only its declaration: DevKit generates the runner. */
const DECLARATION_RELEASE_CHECK = 'devkit check';
const DECLARATION_RELEASE_CHECKS: ReadonlySet<string> = new Set([
  DECLARATION_RELEASE_CHECK,
  'devkit release check',
]);
/** The check of a dual-install project that installs its release boundary before delegating to `devkit`. */
const PREPARED_DECLARATION_RELEASE_CHECK = 'bun run release:prepare && devkit check';
const PREPARED_DECLARATION_RELEASE_CHECKS: ReadonlySet<string> = new Set([
  PREPARED_DECLARATION_RELEASE_CHECK,
  'bun run release:prepare && devkit release check',
]);

const ReleaseEngineLayoutSchema = z.object({
  state: z.enum(['absent', 'adopted', 'partial']),
  releaseCheck: z.enum([
    'missing',
    'canonical',
    'declaration',
    'prepared-declaration',
    'custom',
  ]),
  hasReleasePrepare: z.boolean(),
  hasCanonicalRunner: z.boolean(),
  hasDeclaration: z.boolean(),
  hasReleasePackage: z.boolean(),
  missingPrerequisites: z.array(z.string().min(1)),
});
type ReleaseEngineLayout = z.infer<typeof ReleaseEngineLayoutSchema>;

/**
 * Classify only observable release-engine markers. A generic project-owned
 * `deploy` command is deliberately not evidence that the DevKit engine was
 * adopted.
 *
 * Three layouts are adopted. The release tooling as a package of its own: the canonical check, a
 * `release:prepare` that installs it and the runner file. A single-boundary declaration alone: the
 * check is `devkit-release check`, the project holds its declaration, and neither a runner file nor
 * a release package. And a dual-install declaration without a runner file: the check is
 * `bun run release:prepare && devkit-release check`, the project holds its declaration,
 * `release:prepare` and its release package (`scripts/release/package.json`), and no runner file
 * competing with the generated runner.
 */
export async function classifyReleaseEngineLayout(input: {
  consumerRoot: string;
  rootScripts: Record<string, string>;
}): Promise<ReleaseEngineLayout> {
  const check = input.rootScripts['release:check'];
  const releaseCheck =
    check === undefined
      ? 'missing'
      : check === CANONICAL_RELEASE_CHECK
        ? 'canonical'
        : DECLARATION_RELEASE_CHECKS.has(check)
          ? 'declaration'
          : PREPARED_DECLARATION_RELEASE_CHECKS.has(check)
            ? 'prepared-declaration'
            : 'custom';
  const hasReleasePrepare = Boolean(input.rootScripts['release:prepare']);
  const resolved = await resolveReleaseProjectModule(input.consumerRoot);
  const hasDeclaration = resolved.status === 'found';
  const declarationDir =
    resolved.status === 'found'
      ? path.dirname(resolved.module)
      : path.dirname(RELEASE_RUNNER_PATH);
  const declarationRunnerPath = path.posix.join(declarationDir, 'runner.ts');
  const hasDefaultRunner = await Bun.file(
    path.join(input.consumerRoot, RELEASE_RUNNER_PATH),
  ).exists();
  const hasDeclarationRunner =
    declarationRunnerPath !== RELEASE_RUNNER_PATH &&
    (await Bun.file(path.join(input.consumerRoot, declarationRunnerPath)).exists());
  const hasCanonicalRunner = hasDefaultRunner || hasDeclarationRunner;
  const existingRunnerPath = hasDefaultRunner
    ? RELEASE_RUNNER_PATH
    : declarationRunnerPath;
  const declarationPackagePath =
    declarationDir !== '.'
      ? path.posix.join(declarationDir, 'package.json')
      : 'scripts/release/package.json';
  const hasReleasePackage = await Bun.file(
    path.join(input.consumerRoot, declarationPackagePath),
  ).exists();
  const hasAnyMarker =
    releaseCheck !== 'missing' || hasReleasePrepare || hasCanonicalRunner;
  const declarationRequirement =
    'devkit.config.ts, scripts/release(s)/project-config.ts, scripts/release(s)/declaration.ts, or package.json stitchdevkit.releaseModule';
  const missingPrerequisites =
    releaseCheck === 'declaration'
      ? [
          ...(hasDeclaration ? [] : [declarationRequirement]),
          ...(hasCanonicalRunner ? [`no ${existingRunnerPath}`] : []),
          ...(hasReleasePackage ? [`no ${declarationPackagePath}`] : []),
        ]
      : releaseCheck === 'prepared-declaration'
        ? [
            ...(hasDeclaration ? [] : [declarationRequirement]),
            ...(hasReleasePrepare ? [] : ['release:prepare']),
            ...(hasReleasePackage
              ? []
              : [
                  declarationDir === '.'
                    ? 'scripts/release/package.json'
                    : declarationPackagePath,
                ]),
            ...(hasCanonicalRunner ? [`no ${existingRunnerPath}`] : []),
          ]
        : [
            ...(releaseCheck === 'canonical' ? [] : ['canonical release:check']),
            ...(hasReleasePrepare ? [] : ['release:prepare']),
            ...(hasCanonicalRunner ? [] : [RELEASE_RUNNER_PATH]),
          ];
  const adopted = releaseCheck !== 'custom' && missingPrerequisites.length === 0;
  return ReleaseEngineLayoutSchema.parse({
    state: adopted ? 'adopted' : hasAnyMarker ? 'partial' : 'absent',
    releaseCheck,
    hasReleasePrepare,
    hasCanonicalRunner,
    hasDeclaration,
    hasReleasePackage,
    missingPrerequisites,
  });
}

interface LayoutFinding {
  id: string;
  detail: string;
  blocking?: boolean;
}

const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git']);

/** Every file under `root`; none when `root` is not there (a declaration-alone layout without its declaration). */
async function walkFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
      if (directory === root && isMissing(error)) return [];
      throw error;
    });
    for (const entry of entries) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolute);
        continue;
      }
      if (entry.isFile()) found.push(absolute);
    }
  };
  await visit(root);
  return found;
}

async function isTextFile(file: string): Promise<boolean> {
  if ((await stat(file)).size > 1024 * 1024) return false;
  const head = new Uint8Array(await Bun.file(file).slice(0, 1024).arrayBuffer());
  return !head.includes(0);
}

function invokesDevkitVerifyGate(command: string | undefined): boolean {
  if (!command) return false;
  return command
    .split(/&&|\|\||[;\n|]/u)
    .some(
      (segment) =>
        /(?:^|[\s(/])(?:devkit\s+verify|devkit-verify)(?:\s|$)/u.test(segment) &&
        /(?:^|\s)--gate(?:\s|$)/u.test(segment),
    );
}

/**
 * The canonical `gate` requirement is satisfied either by a dedicated `gate` script or by
 * `devkit:verify` invoking `devkit verify --gate` / `devkit-verify --gate` when `.devkit/gate.json`
 * (or the default `check` + `test` scripts when `.devkit/gate.json` is absent) resolves cleanly.
 */
async function hasCanonicalGateScript(
  consumerRoot: string,
  rootScripts: Record<string, string>,
): Promise<boolean> {
  if (rootScripts.gate) return true;
  if (!invokesDevkitVerifyGate(rootScripts['devkit:verify'])) return false;
  const declared = await readDeclaredGateDeclaration(consumerRoot);
  if (declared.status === 'ok') return true;
  if (declared.status !== 'absent') return false;
  return missingDefaultGateScripts(rootScripts).length === 0;
}

/**
 * Inspect the release boundary against the conventions.
 *
 * `releaseRoot` is derived from the receipt rather than assumed, so this stays
 * free of any consumer's directory names.
 */
export async function inspectConsumerLayout(input: {
  consumerRoot: string;
  releaseRoot: string;
  rootScripts: Record<string, string>;
  version: string | null;
  /**
   * Files the updater rewrites itself. They name the version by construction —
   * a `file:` spec points at a versioned archive — so reporting them would ask
   * the consumer for work that is not theirs and bury the findings that are.
   */
  updaterOwnedFiles: readonly string[];
}): Promise<LayoutFinding[]> {
  const findings: LayoutFinding[] = [];
  const releaseLayout = await classifyReleaseEngineLayout(input);

  const entries: string[] = await readdirOrEmpty(input.releaseRoot);
  const graphJson = entries.includes('component-graph.json');
  const graphCode = entries.some((entry) => /^component-graph\.[cm]?[jt]s$/.test(entry));
  if (!graphJson && graphCode) {
    findings.push({
      id: 'layout-graph-as-data',
      detail:
        'component graph is declared as code; keep it in component-graph.json so tools can read it without executing consumer code',
    });
  } else if (graphJson) {
    // tolerates: a component graph that cannot be read or parsed; the finding below reports it as not readable.
    const parsed = await Bun.file(path.join(input.releaseRoot, 'component-graph.json'))
      .json()
      .catch(() => null);
    if (!z.object({ schemaVersion: z.number() }).safeParse(parsed).success) {
      findings.push({
        id: 'layout-graph-as-data',
        detail: 'component-graph.json is not readable as a schema-versioned document',
      });
    }
  }

  const hasGate = await hasCanonicalGateScript(input.consumerRoot, input.rootScripts);
  const missingScripts = CANONICAL_RELEASE_SCRIPTS.filter((name) =>
    name === 'gate' ? !hasGate : !input.rootScripts[name],
  );
  if (missingScripts.length > 0) {
    findings.push({
      id: 'layout-canonical-scripts',
      detail:
        releaseLayout.state === 'absent'
          ? `package.json does not declare ${missingScripts.join(', ')}; the DevKit release engine is not adopted, so the updater preserves the project-owned deployment layout`
          : `package.json does not declare ${missingScripts.join(', ')}; one instruction cannot fit every consumer while command names differ`,
    });
  }
  if (releaseLayout.state === 'partial') {
    findings.push({
      id: 'layout-release-engine-partial',
      blocking: true,
      detail: `partial DevKit release-engine layout; missing or incompatible: ${releaseLayout.missingPrerequisites.join(', ')}. Complete the canonical release boundary or remove its partial markers before updating`,
    });
  }
  /*
   * The remediation names what must exist before it is safe to apply. The
   * canonical check runs gates and builds from the declared component graph,
   * so a step that lived only inside this script simply stops running — an
   * instruction that is formally correct and quietly reduces the check. One
   * consumer kept its whole test suite here and nowhere else.
   */
  if (releaseLayout.releaseCheck === 'custom') {
    findings.push({
      id: 'layout-release-check-command',
      blocking: true,
      detail:
        `custom release:check is preserved; set it exactly to "${CANONICAL_RELEASE_CHECK}" ` +
        `(or "${DECLARATION_RELEASE_CHECK}" / "${PREPARED_DECLARATION_RELEASE_CHECK}" for a project that keeps only its declaration) ` +
        'to run current bytes in the isolated DevKit candidate. Declared gates and builds now ' +
        'run from the component graph: declare anything inlined here that the graph does not ' +
        'already name, or it stops running',
    });
  }
  if (input.version) {
    const owned = new Set(input.updaterOwnedFiles.map((file) => path.resolve(file)));
    const offenders: string[] = [];
    for (const file of await walkFiles(input.releaseRoot)) {
      if (owned.has(path.resolve(file))) continue;
      if (!(await isTextFile(file))) continue;
      /*
       * Comments are dropped first. The rule is about a pin that will go stale,
       * and a version named in prose is not one: it dates the explanation
       * beside it. Reading the file as raw text made the two the same finding,
       * and the only way to clear it was to delete the fact.
       */
      const content = codeWithoutComments(file, await readFile(file, 'utf8'));
      if (!content.includes(input.version)) continue;
      offenders.push(path.relative(input.consumerRoot, file).replaceAll('\\', '/'));
    }
    if (offenders.length > 0) {
      findings.push({
        id: 'layout-version-free',
        detail: `release boundary still names version ${input.version} in ${offenders.join(', ')}; only the pinned suite digest should change on upgrade`,
      });
    }
  }

  return findings;
}
