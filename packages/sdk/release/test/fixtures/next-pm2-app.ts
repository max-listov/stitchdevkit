import { cp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import nextPackage from 'next/package.json';
import workspace from '../../../../../package.json';
import { NATIVE_NEXT_TEMPLATE } from '../../../../../test/fixtures/linux-cgroup.ts';
import { requireProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { withKernelFileLock } from '../../src/system/kernel-file-lock.ts';

/** The Next the workspace declares; the app runs the installed one, which must be it. */
export const declaredNext = workspace.devDependencies.next;
export const installedNext = nextPackage.version;

const builds = temporaryRoots({ outsideRunner: 'caller-owns' });

/** Each lane builds with its own installed dependencies. Each case receives an independent app. */
export async function buildNextPm2App(root: string) {
  const template = Bun.env[NATIVE_NEXT_TEMPLATE];
  if (!template) return compileNextPm2App(root);
  await withKernelFileLock(
    `${template}.lock`,
    async () => {
      if (await Bun.file(path.join(template, '.next/BUILD_ID')).exists()) return;
      const preparing = await builds.under(path.dirname(template), 'next-pm2-build-');
      try {
        await compileNextPm2App(preparing);
        await rename(preparing, template);
      } finally {
        await rm(preparing, { recursive: true, force: true });
      }
    },
    undefined,
    120_000,
  );
  await cp(template, root, { recursive: true, verbatimSymlinks: true });
}

async function compileNextPm2App(root: string) {
  await mkdir(path.join(root, 'pages/api'), { recursive: true });
  await symlink(
    path.join(process.cwd(), 'node_modules'),
    path.join(root, 'node_modules'),
  );
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: {
        next: declaredNext,
        react: workspace.devDependencies.react,
        'react-dom': workspace.devDependencies['react-dom'],
      },
    }),
  );
  await writeFile(
    path.join(root, 'next.config.js'),
    'module.exports = { experimental: { cpus: 1 } };\n',
  );
  await writeFile(
    path.join(root, 'pages/index.jsx'),
    'export default function Page() { return <p>Real Next stop contract</p>; }\n',
  );
  await writeFile(
    path.join(root, 'pages/api/identity.js'),
    'export default function identity(req,res) { res.json({sha:process.env.DEVKIT_RELEASE_SHA}); }\n',
  );
  await writeFile(
    path.join(root, 'pages/api/slow.js'),
    `
import fs from 'node:fs';
import path from 'node:path';
export default async function slow(req,res) {
 const state=process.env.DEVKIT_RELEASE_STATE_ROOT;
 const sha=process.env.DEVKIT_RELEASE_SHA;
 fs.writeFileSync(path.join(state,'request-started-'+sha),'started');
 const deadline=Date.now()+15000;
 while (!fs.existsSync(path.join(state,'release-request-'+sha))) {
   if (Date.now()>deadline) { res.status(500).end('drain deadline'); return; }
   await new Promise(resolve=>setTimeout(resolve,20));
 }
 res.json({sha,drained:true});
}
`,
  );
  await writeFile(
    path.join(root, 'start.js'),
    `
const path=require('node:path');
const fs=require('node:fs');
const sha=process.env.DEVKIT_RELEASE_SHA;
const state=process.env.DEVKIT_RELEASE_STATE_ROOT;
const child=Bun.spawn([process.execPath,path.join(__dirname,'node_modules/next/dist/bin/next'),'start','--hostname',process.argv[3]??'127.0.0.1','--port',process.argv[2]], {cwd:__dirname,stdout:'inherit',stderr:'inherit'});
fs.writeFileSync(path.join(state,'next-child-'+sha),String(child.pid));
for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{
 fs.writeFileSync(path.join(state,'next-signal-'+sha),signal);
 child.kill(signal);
});
child.exited.then(code=>process.exit(code));
`,
  );
  await requireProcess(
    [
      process.execPath,
      path.join(root, 'node_modules/next/dist/bin/next'),
      'build',
      '--webpack',
    ],
    root,
    { timeoutMs: 90000, environmentWith: { NEXT_TELEMETRY_DISABLED: '1' } },
  );
  // Subsequent cases start this production build. Webpack's incremental compiler cache stays out of their copies.
  await rm(path.join(root, '.next/cache'), { recursive: true, force: true });
}
