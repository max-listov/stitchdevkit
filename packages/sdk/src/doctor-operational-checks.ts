import { readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { PassportSchema } from '../quality/src/passport-schema.ts';
import { inspectWorkspaceVersions } from '../quality/src/workspace-versions.ts';
import type { LoadedReleaseContext } from './accountability/inspect.ts';
import { metadataOutput } from './accountability/support.ts';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import { classifyReleaseEngineLayout, inspectConsumerLayout } from './consumer-layout.ts';
import { type DoctorCheck, fileState, unreadableReason } from './doctor-schema.ts';
import { type Presence, presenceOf } from './fs-presence.ts';
import { parseJsonOrNull } from './json-text.ts';
import { nodeTargetRoot } from './node-target-root.ts';
import { TargetBindingStrategySchema } from './release-availability.ts';
import { inspectAvailabilityMeasurementPolicy } from './release-availability-policy.ts';
import {
  PROJECT_CONFIG_MODULE,
  RELEASE_PROJECT_MODULES,
  RELEASE_RUNNER_PATH,
  resolveReleaseProjectModule,
} from './release-project-modules.ts';

/**
 * What a failed project-declaration check says: that the declaration is missing from a
 * project module that loaded, or that the module did not load and so nothing could be checked.
 */
export function missingDeclarationDetail(
  label: string,
  moduleLoaded: boolean,
  module: string = PROJECT_CONFIG_MODULE,
): string {
  return moduleLoaded
    ? `${label} is missing from ${module}`
    : `${label} cannot be checked: ${module} does not load as a release project`;
}

const LIBRARY_RELEASE_IMPORT_RE =
  /(?:^|[;\r\n])\s*(?:import|export)\s+(?:type\s+)?(?:\*\s+as\s+[$\w]+|\{[^}]*\}|[$\w]+(?:\s*,\s*(?:\*\s+as\s+[$\w]+|\{[^}]*\}))?)\s+from\s+['"]stitchdevkit\/release\/library['"]/;

/** Strips JS/TS line and block comments while keeping string and template literals intact. */
function stripJsComments(source: string): string {
  let out = '';
  let state: 'code' | 'single' | 'double' | 'template' | 'line' | 'block' = 'code';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';
    if (state === 'line') {
      if (ch === '\n' || ch === '\r') {
        state = 'code';
        out += ch;
      }
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 1;
        out += ' ';
      }
      continue;
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < source.length) {
          out += next;
          i += 1;
        }
        continue;
      }
      if (
        (state === 'single' && ch === "'") ||
        (state === 'double' && ch === '"') ||
        (state === 'template' && ch === '`')
      ) {
        state = 'code';
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      state = 'line';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block';
      i += 1;
      continue;
    }
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'template';
    out += ch;
  }
  return out;
}

function importsLibraryReleaseContract(source: string): boolean {
  return LIBRARY_RELEASE_IMPORT_RE.test(stripJsComments(source));
}

/** Reads the release project (or library release shape) out of whichever form the module exports, in the consumer's own runtime. */
const READ_RELEASE_PROJECT =
  'const m=await import(process.argv[1]); const hasAppExport="releaseProject" in m||"managedApplicationRelease" in m||"staticSiteRelease" in m||"releaseDeployConfig" in m; const p=m.releaseProject??m.managedApplicationRelease?.project??m.staticSiteRelease?.project??m.releaseDeployConfig?.project; const u=p?.productRelease?.unit??m.productUnit; const isLib=(v)=>Boolean(v&&typeof v==="object"&&typeof v.stageEntry==="string"&&v.stageEntry.length>0&&typeof v.forge?.repository==="string"&&v.forge.repository.length>0&&typeof v.journal?.projectId==="string"&&v.journal.projectId.length>0&&Array.isArray(v.tags)&&v.tags.length>0&&Array.isArray(v.proofs)&&v.proofs.length>0); const hasLibraryObjectExport=!hasAppExport&&Object.values(m).some(isLib); const hasExportedFunction=!hasAppExport&&Object.values(m).some((v)=>typeof v==="function"); console.log(JSON.stringify({hasAppExport,hasLibraryObjectExport,hasExportedFunction,id:p?.id,observation:p?.observation,runtimeManifest:p?.runtimeManifest,hostApps:p?.hostApps,runtimeRoot:p?.runtimeRoot,hasAvailabilityMeasurement:p?.availabilityMeasurement!==undefined,availabilityMeasurementNotApplicable:typeof p?.availabilityMeasurementNotApplicable==="string"?p.availabilityMeasurementNotApplicable:undefined,targetBindingStrategy:p?.processActivation?.targetBindingStrategy,hasHttpSurface:(Array.isArray(p?.runtimeManifest?.routes)&&p.runtimeManifest.routes.length>0)||(Array.isArray(p?.runtimeManifest?.targets)&&p.runtimeManifest.targets.some((t)=>t?.kind==="static"))||(Array.isArray(p?.environmentNames?.ports)&&p.environmentNames.ports.length>0)||(Array.isArray(p?.processes)&&p.processes.some((pr)=>Array.isArray(pr?.portEnv)&&pr.portEnv.length>0))||(Array.isArray(p?.probes)&&p.probes.some((pr)=>pr?.phase==="public")),productUnit:u&&typeof u==="object"?{kind:typeof u.kind==="string"?u.kind:undefined,versionStrategyKind:typeof u.versionStrategy?.kind==="string"?u.versionStrategy.kind:null}:undefined}))';

/**
 * Checks single-version CalVer compliance for `kind: "application"` release units: private
 * workspace sub-packages must not carry duplicate `"version"` fields, and applications without
 * `versionStrategy: { kind: "calendar" }` surface an explicit advisory warning.
 */
async function applicationVersioningCheck(input: {
  root: string;
  versionStrategyKind: string | null;
}): Promise<DoctorCheck> {
  const rawPassport = await readBoundedRegularFileOrNull(
    path.join(input.root, '.passport.json'),
  );
  const parsedPassport =
    rawPassport === null ? null : PassportSchema.safeParse(parseJsonOrNull(rawPassport));
  const passport = parsedPassport?.success ? parsedPassport.data : null;
  let workspaceFindings: string[];
  try {
    const report = await inspectWorkspaceVersions({ root: input.root, passport });
    workspaceFindings = report.findings.map((finding) => finding.detail);
  } catch (error) {
    return {
      id: 'application-versioning',
      status: 'failed',
      blocking: false,
      detail: `cannot inspect workspace package versions for application unit: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const calendarWarning =
    input.versionStrategyKind === 'calendar'
      ? null
      : 'application release unit does not declare versionStrategy: { kind: "calendar", timeZone: "UTC" }';
  if (workspaceFindings.length > 0) {
    const parts = [
      ...workspaceFindings,
      ...(calendarWarning === null ? [] : [calendarWarning]),
    ];
    return {
      id: 'application-versioning',
      status: 'failed',
      blocking: false,
      detail: parts.join('; '),
    };
  }
  if (calendarWarning !== null) {
    return {
      id: 'application-versioning',
      status: 'warning',
      blocking: false,
      detail: calendarWarning,
    };
  }
  return {
    id: 'application-versioning',
    status: 'passed',
    blocking: false,
    detail:
      'application uses calendar versioning with a single root version across workspace packages',
  };
}

/** What a failed node-catalog check says, from how the catalog read ended and what it held. */
export function catalogRowDetail(input: {
  read: Presence<string>;
  valid: boolean;
}): string {
  if (input.read.status === 'unavailable')
    return `the node catalog cannot be read (${unreadableReason(input.read.cause)})`;
  if (input.read.status === 'ok' && !input.valid)
    return 'the node catalog is not a valid catalog, so its row for this deployment cannot be found';
  return 'active deployment has no node catalog row';
}

/**
 * What the project declares to the node — release observation, the runtime manifest, host apps
 * registration — and, where it names a runtime root, whether the active release has its terminal
 * receipt and a row in the node catalog.
 */
export async function operationalChecks(
  root: string,
  nodeRoot: string | undefined,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  /*
   * The suite can be perfectly installed while the deployment remains absent
   * from the node operator surface.  Load the one canonical project module and
   * report each declaration separately; a missing manifest is not disguised as
   * a successful dependency adoption.
   */
  const resolvedModule = await resolveReleaseProjectModule(root);
  if (resolvedModule.status === 'invalid') {
    checks.push({
      id: 'release-engine',
      status: 'failed',
      blocking: true,
      detail: `package.json stitchdevkit.releaseModule (${resolvedModule.configured}) is invalid: ${resolvedModule.reason}`,
    });
    return checks;
  }
  const module = resolvedModule.status === 'found' ? resolvedModule.module : null;
  const operationalRead =
    module === null
      ? null
      : await metadataOutput(
          [process.execPath, '-e', READ_RELEASE_PROJECT, path.join(root, module)],
          root,
        );
  const rawOperationalJson =
    operationalRead === null || operationalRead.exitCode !== 0
      ? null
      : parseJsonOrNull(operationalRead.output);
  const libraryProbe =
    rawOperationalJson === null
      ? null
      : z
          .object({
            hasAppExport: z.boolean(),
            hasLibraryObjectExport: z.boolean(),
            hasExportedFunction: z.boolean(),
          })
          .loose()
          .safeParse(rawOperationalJson);
  const isLibraryDeclaration =
    module !== null &&
    libraryProbe?.success === true &&
    !libraryProbe.data.hasAppExport &&
    (libraryProbe.data.hasLibraryObjectExport ||
      (libraryProbe.data.hasExportedFunction &&
        importsLibraryReleaseContract(
          (await readBoundedRegularFileOrNull(path.join(root, module))) ?? '',
        )));
  const operational =
    rawOperationalJson === null || isLibraryDeclaration
      ? null
      : z
          .object({
            id: z.string().min(1),
            observation: z.object({ enabled: z.boolean() }).optional(),
            runtimeManifest: z.unknown().optional(),
            hostApps: z.object({ enabled: z.boolean() }).optional(),
            runtimeRoot: z.string().startsWith('/').optional(),
            hasAvailabilityMeasurement: z.boolean().optional(),
            availabilityMeasurementNotApplicable: z.string().trim().min(1).optional(),
            targetBindingStrategy: TargetBindingStrategySchema.optional(),
            hasHttpSurface: z.boolean().optional(),
            productUnit: z
              .object({
                kind: z.string().optional(),
                versionStrategyKind: z.string().nullable().optional(),
              })
              .loose()
              .optional(),
          })
          .loose()
          .safeParse(rawOperationalJson);
  const operationalChecks = [
    {
      id: 'release-observation',
      present: operational?.success === true && operational.data.observation?.enabled,
      detail: 'release observation declaration',
    },
    {
      id: 'runtime-manifest',
      present:
        operational?.success === true && operational.data.runtimeManifest !== undefined,
      detail: 'runtime manifest declaration',
    },
    {
      id: 'host-apps-registration',
      present: operational?.success === true && operational.data.hostApps?.enabled,
      detail: 'host apps registration declaration',
    },
  ];
  /*
   * Those three describe a consumer the DevKit engine releases. A consumer with no release
   * project module ships its runtime through its own pipeline (and may declare its units to the
   * node with node-unit-declare): for it they do not apply, which is said once rather than
   * failed three times. A module that is there and does not load is still a failure.
   */
  if (module === null)
    checks.push({
      id: 'release-engine',
      status: 'passed',
      blocking: false,
      detail: `not released by the DevKit engine: there is no ${RELEASE_PROJECT_MODULES.join(' or ')}, so release observation, the runtime manifest and host apps registration do not apply`,
    });
  else if (isLibraryDeclaration)
    checks.push({
      id: 'release-engine',
      status: 'passed',
      blocking: false,
      detail: `${module} declares a library release (stitchdevkit/release/library): application release observation, the runtime manifest and host apps registration do not apply`,
    });
  else {
    for (const check of operationalChecks) {
      checks.push({
        id: check.id,
        status: check.present ? 'passed' : 'failed',
        blocking: false,
        detail: check.present
          ? `${check.detail} is present`
          : missingDeclarationDetail(check.detail, operational?.success === true, module),
      });
    }
    if (operational?.success === true) {
      const verdict = inspectAvailabilityMeasurementPolicy({
        targetBindingStrategy: operational.data.targetBindingStrategy ?? 'disruptive',
        hasAvailabilityMeasurement: operational.data.hasAvailabilityMeasurement === true,
        ...(operational.data.availabilityMeasurementNotApplicable === undefined
          ? {}
          : {
              availabilityMeasurementNotApplicable:
                operational.data.availabilityMeasurementNotApplicable,
            }),
        hasHttpSurface: operational.data.hasHttpSurface === true,
      });
      checks.push({
        id: 'availability-measurement',
        status: verdict.status,
        blocking: verdict.status === 'failed',
        detail: verdict.detail,
      });
      if (operational.data.productUnit?.kind === 'application') {
        checks.push(
          await applicationVersioningCheck({
            root,
            versionStrategyKind: operational.data.productUnit.versionStrategyKind ?? null,
          }),
        );
      }
    }
  }
  if (operational?.success && operational.data.runtimeRoot) {
    const runtimeRoot = operational.data.runtimeRoot;
    const currentLink = await presenceOf(() =>
      readlink(path.join(runtimeRoot, 'current')),
    );
    if (currentLink.status === 'unavailable')
      checks.push({
        id: 'terminal-release-receipt',
        status: 'failed',
        blocking: true,
        detail: `the active release link cannot be read (${unreadableReason(currentLink.cause)}), so the terminal receipt cannot be checked`,
      });
    if (currentLink.status === 'ok') {
      const current = currentLink.value;
      const activeSha = path.basename(current);
      const terminalReceipt = path.join(
        operational.data.runtimeRoot,
        'state/runtime/receipts',
        `${activeSha}.json`,
      );
      const terminalState = await fileState(terminalReceipt);
      checks.push({
        id: 'terminal-release-receipt',
        status: terminalState.status === 'ok' ? 'passed' : 'failed',
        blocking: true,
        detail:
          terminalState.status === 'ok'
            ? `terminal receipt exists for active ${activeSha}`
            : terminalState.status === 'absent'
              ? `terminal receipt is missing for active ${activeSha}`
              : `terminal receipt for active ${activeSha} cannot be read (${unreadableReason(terminalState.cause)})`,
      });
      const catalogRoot = path.join(
        nodeTargetRoot({ targetRoot: nodeRoot }),
        'var/lib/stitchdevkit/apps',
      );
      const catalogRead = await presenceOf(() =>
        readFile(path.join(catalogRoot, 'catalog.json'), 'utf8'),
      );
      /* A catalog that is not there, or does not parse, has no row; one that cannot be read is unknown. */
      const catalog =
        catalogRead.status !== 'ok'
          ? null
          : z
              .object({
                deployments: z.array(
                  z.object({ identity: z.object({ projectId: z.string() }) }).loose(),
                ),
              })
              .loose()
              .safeParse(parseJsonOrNull(catalogRead.value));
      const registered =
        catalog?.success === true &&
        catalog.data.deployments.some(
          (deployment) => deployment.identity.projectId === operational.data.id,
        );
      checks.push({
        id: 'host-apps-catalog-row',
        status: registered ? 'passed' : 'failed',
        blocking: true,
        detail: registered
          ? 'active deployment is registered in the node catalog'
          : catalogRowDetail({ read: catalogRead, valid: catalog?.success === true }),
      });
    }
  }
  return checks;
}

/** The gate attestation is machine-local: Git does not track it. */
export async function attestationCheck(
  root: string,
  attestationPath: string,
): Promise<DoctorCheck> {
  const attestationRelative = path.relative(root, attestationPath).replaceAll('\\', '/');
  /*
   * `:(literal)` and `--` because this is a consumer-declared path, not a
   * pattern: a declaration beginning with `:` would otherwise read as pathspec
   * magic and silence the check while the file stays committed.
   */
  const pathspec = ['--', `:(literal)${attestationRelative}`];
  const inIndex = await metadataOutput(
    ['git', 'ls-files', '--error-unmatch', ...pathspec],
    root,
  );
  /* HEAD as well as the index: a staged-only `git rm --cached` still ships the
   * file to every clone, and the next checkout restores it. */
  const inHead = await metadataOutput(
    ['git', 'ls-tree', '--name-only', 'HEAD', ...pathspec],
    root,
  );
  const cannotJudge = inIndex.exitCode === 128;
  const tracked = inIndex.exitCode === 0 || inHead.output.length > 0;
  return {
    id: 'attestation-untracked',
    status: cannotJudge || tracked ? 'failed' : 'passed',
    blocking: true,
    detail: cannotJudge
      ? `cannot judge ${attestationRelative}: ${root} is not a Git work tree`
      : tracked
        ? `${attestationRelative} is tracked: run git rm --cached '${attestationRelative}' and ignore it`
        : `${attestationRelative} is machine-local`,
  };
}

/**
 * The release boundary follows the canonical layout.
 *
 * The release boundary is whichever managed install root is not the consumer root — derived from
 * the receipt rather than assumed, so no directory name of any consumer appears here. A consumer
 * that installs everything in one boundary has a release layout only when its `release:check` says
 * it releases from the declaration alone (`devkit-release check`): its release is then the
 * directory of the declaration, which `devkit-release` runs from. Any other single-boundary
 * consumer has no separate release layout to inspect and gets no finding about one.
 */
export async function layoutChecks(input: {
  root: string;
  installRoots: readonly string[];
  rootScripts: Record<string, string>;
  loaded: LoadedReleaseContext;
  currentVersion: string | null;
}): Promise<DoctorCheck[]> {
  const { root, installRoots, rootScripts, loaded, currentVersion } = input;
  const checks: DoctorCheck[] = [];
  const resolvedModule = await resolveReleaseProjectModule(root);
  const declarationDirectory =
    resolvedModule.status === 'found'
      ? path.dirname(resolvedModule.module)
      : path.dirname(RELEASE_RUNNER_PATH);
  const releaseRoot =
    installRoots.find((installRoot) => installRoot !== root) ??
    ((await classifyReleaseEngineLayout({ consumerRoot: root, rootScripts }))
      .releaseCheck === 'declaration' && declarationDirectory !== '.'
      ? path.join(root, declarationDirectory)
      : undefined);
  if (releaseRoot) {
    const layoutFindings = await inspectConsumerLayout({
      consumerRoot: root,
      releaseRoot,
      rootScripts,
      version: currentVersion,
      updaterOwnedFiles: [
        ...loaded.dependencies.flatMap((entry) =>
          entry.packageFiles.map((file) => path.join(root, file)),
        ),
        ...installRoots.map((installRoot) => path.join(installRoot, 'bun.lock')),
      ],
    });
    /*
     * Advisory while the fleet converges: these conventions make one
     * instruction fit every consumer, but a consumer that ignores them still
     * releases correctly. Raising them to blocking is a separate decision.
     */
    for (const finding of layoutFindings) {
      checks.push({
        id: finding.id,
        status: 'failed',
        blocking: finding.blocking ?? false,
        detail: finding.detail,
      });
    }
    if (layoutFindings.length === 0) {
      checks.push({
        id: 'layout',
        status: 'passed',
        blocking: false,
        detail: 'release boundary follows the canonical layout',
      });
    }
  }
  return checks;
}
