import path from 'node:path';
import { z } from 'zod';
import {
  type ReleaseUnit,
  ReleaseUnitSchema,
} from '../release/src/release/unit-contract.ts';
import { metadataOutput } from './accountability/support.ts';
import { parseJsonOrNull } from './json-text.ts';
import { resolveReleaseProjectModule } from './release-project-modules.ts';

/**
 * Reads a project's release declaration in a child `bun`, the way the release runner loads it: a
 * declaration is a module the project wrote, so it is imported where its own dependencies resolve,
 * and a `defineApp` default export is expanded by the project's installed DevKit. The child prints
 * one JSON line of what it found; `devkit doctor` and `devkit quality check` read that line.
 */
export const READ_RELEASE_PROJECT =
  'const loaded=await import(process.argv[1]); let m=loaded; if(loaded.default!==undefined){if(!process.argv[2]){console.log(JSON.stringify({declarationRefused:"stitchdevkit is not installed in this project; run bun install to inspect defineApp declarations"}));process.exit(0);}try{m=await (await import(process.argv[2])).releaseDeclarationOf(loaded,process.argv[3]);}catch(error){console.log(JSON.stringify({declarationRefused:String(error?.message??error)}));process.exit(0);}} const hasAppExport="releaseProject" in m||"managedApplicationRelease" in m||"staticSiteRelease" in m||"releaseDeployConfig" in m; const p=m.releaseProject??m.managedApplicationRelease?.project??m.staticSiteRelease?.project??m.releaseDeployConfig?.project; const u=p?.productRelease?.unit??m.productUnit; const sb=p?.processSupervisor?.runtimeBindings?.kind==="systemd"?p.processSupervisor.runtimeBindings.processes:undefined; const isLib=(v)=>Boolean(v&&typeof v==="object"&&typeof v.stageEntry==="string"&&v.stageEntry.length>0&&typeof v.forge?.repository==="string"&&v.forge.repository.length>0&&typeof v.journal?.projectId==="string"&&v.journal.projectId.length>0&&Array.isArray(v.tags)&&v.tags.length>0&&Array.isArray(v.proofs)&&v.proofs.length>0); const hasLibraryObjectExport=!hasAppExport&&Object.values(m).some(isLib); const hasExportedFunction=!hasAppExport&&Object.values(m).some((v)=>typeof v==="function"); const buildCommands=p?.componentCommands?.builds&&typeof p.componentCommands.builds==="object"?Object.entries(p.componentCommands.builds).map(([id,cmd])=>({id,...(typeof cmd?.executable==="string"?{executable:cmd.executable}:{}),args:Array.isArray(cmd?.args)?cmd.args.filter((a)=>typeof a==="string"):[],...(typeof cmd?.cwd==="string"?{cwd:cmd.cwd}:{})})):undefined; console.log(JSON.stringify({hasAppExport,hasLibraryObjectExport,hasExportedFunction,id:p?.id,observation:p?.observation,runtimeManifest:p?.runtimeManifest,hostApps:p?.hostApps,runtimeRoot:p?.runtimeRoot,supervisorId:typeof p?.processSupervisor?.id==="string"?p.processSupervisor.id:undefined,processes:Array.isArray(p?.processes)?p.processes.map((pr)=>{const b=typeof pr?.name==="string"?sb?.[pr.name]?.boot:undefined;const interp=typeof pr?.interpreter==="string"?pr.interpreter:typeof b?.launcher==="string"?b.launcher:undefined;const interpArgs=Array.isArray(b?.launcherArgs)?b.launcherArgs:undefined;const args=Array.isArray(pr?.args)?pr.args:Array.isArray(b?.args)?b.args:undefined;return {name:pr?.name,executable:pr?.executable,...(interp!==undefined?{interpreter:interp}:{}),...(interpArgs!==undefined?{interpreterArgs:interpArgs}:{}),...(args!==undefined?{args}:{}),outputs:Array.isArray(pr?.outputs)?pr.outputs:[],runtimeStatePaths:Array.isArray(pr?.runtimeStatePaths)?pr.runtimeStatePaths:[]};}):[],...(buildCommands!==undefined?{buildCommands}:{}),hasAvailabilityMeasurement:p?.availabilityMeasurement!==undefined,availabilityMeasurementNotApplicable:typeof p?.availabilityMeasurementNotApplicable==="string"?p.availabilityMeasurementNotApplicable:undefined,targetBindingStrategy:p?.processActivation?.targetBindingStrategy,hasHttpSurface:(Array.isArray(p?.runtimeManifest?.routes)&&p.runtimeManifest.routes.length>0)||(Array.isArray(p?.runtimeManifest?.targets)&&p.runtimeManifest.targets.some((t)=>t?.kind==="static"))||(Array.isArray(p?.environmentNames?.ports)&&p.environmentNames.ports.length>0)||(Array.isArray(p?.processes)&&p.processes.some((pr)=>Array.isArray(pr?.portEnv)&&pr.portEnv.length>0))||(Array.isArray(p?.probes)&&p.probes.some((pr)=>pr?.phase==="public")),productUnit:u&&typeof u==="object"?{kind:typeof u.kind==="string"?u.kind:undefined,versionStrategyKind:typeof u.versionStrategy?.kind==="string"?u.versionStrategy.kind:null}:undefined,productReleaseUnit:u&&typeof u==="object"?u:undefined}))';

/** Resolve `bun` for child inspection; inside a compiled `$bunfs` binary `process.execPath` is not `bun`. */
export function resolveDeclarationBun(): string | null {
  return Bun.main.includes('$bunfs') ? Bun.which('bun') : process.execPath;
}

/**
 * Resolve the `app-module` expander for `defineApp` declarations. Inside a compiled `$bunfs`
 * binary, `import.meta.dir` is virtual and cannot be imported by a child `bun -e` process, so we
 * locate the project's installed `stitchdevkit` package on disk instead.
 */
export function resolveDeclarationAppModule(root: string, moduleFile: string): string {
  if (!Bun.main.includes('$bunfs')) {
    return Bun.resolveSync('../release/src/app/app-module.js', import.meta.dir);
  }
  const searchDirs = [...new Set([path.dirname(moduleFile), root])];
  for (const dir of searchDirs) {
    try {
      const pkgJson = Bun.resolveSync('stitchdevkit/package.json', dir);
      const pkgDir = path.dirname(pkgJson);
      for (const candidate of [
        './release/src/app/app-module.js',
        './release/src/app/app-module.ts',
      ]) {
        try {
          return Bun.resolveSync(candidate, pkgDir);
        } catch {
          // tolerates: source vs built stitchdevkit layouts carry .ts or .js app-module entrypoints.
        }
      }
    } catch {
      // tolerates: stitchdevkit may not be installed in this directory when running standalone host doctor.
    }
  }
  return '';
}

/** What the declaration of a project names of its product release, or why nothing is named. */
type DeclaredProductUnit =
  | { status: 'declared'; module: string; unit: ReleaseUnit }
  | { status: 'none'; module: string | null }
  | { status: 'unreadable'; module: string; reason: string };

/**
 * The product release unit a project's declaration names, read as the release reads it. A project
 * without a release declaration, or whose declaration names no product release, has none; a
 * declaration that does not load, or names a unit the release would not accept, is unreadable, and
 * the reason says which.
 */
export async function readDeclaredProductUnit(
  root: string,
): Promise<DeclaredProductUnit> {
  const resolved = await resolveReleaseProjectModule(root);
  if (resolved.status === 'invalid')
    return {
      status: 'unreadable',
      module: resolved.configured,
      reason: `package.json stitchdevkit.releaseModule is invalid: ${resolved.reason}`,
    };
  if (resolved.status !== 'found') return { status: 'none', module: null };
  const bun = resolveDeclarationBun();
  if (bun === null)
    return {
      status: 'unreadable',
      module: resolved.module,
      reason: 'bun is not on PATH',
    };
  const moduleFile = path.join(root, resolved.module);
  const read = await metadataOutput(
    [
      bun,
      '-e',
      READ_RELEASE_PROJECT,
      moduleFile,
      resolveDeclarationAppModule(root, moduleFile),
      root,
    ],
    root,
  );
  const json = read.exitCode === 0 ? parseJsonOrNull(read.output) : null;
  const facts = z
    .object({
      declarationRefused: z.string().optional(),
      productReleaseUnit: z.unknown().optional(),
    })
    .loose()
    .safeParse(json);
  if (!facts.success)
    return {
      status: 'unreadable',
      module: resolved.module,
      reason: `the declaration did not load (exit ${read.exitCode}): ${read.output.slice(-400)}`,
    };
  if (facts.data.declarationRefused !== undefined)
    return {
      status: 'unreadable',
      module: resolved.module,
      reason: facts.data.declarationRefused,
    };
  if (facts.data.productReleaseUnit === undefined)
    return { status: 'none', module: resolved.module };
  const unit = ReleaseUnitSchema.safeParse(facts.data.productReleaseUnit);
  return unit.success
    ? { status: 'declared', module: resolved.module, unit: unit.data }
    : {
        status: 'unreadable',
        module: resolved.module,
        reason: `its product release unit is not one the release accepts: ${unit.error.issues[0]?.message ?? 'invalid'}`,
      };
}
