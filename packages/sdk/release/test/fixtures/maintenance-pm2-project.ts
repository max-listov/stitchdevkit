import { Database } from 'bun:sqlite';
import { appendFile, cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../../test/fixtures/git.ts';
import { createReleaseFixture, fixtureReleasePlan } from '../project-fixture.ts';
import { HIGHEST_BLOCKED_PORT } from './fetch-blocked-ports.ts';
import { maintenanceBrowserWorker } from './maintenance-pm2-browser.ts';
import {
  MAINTENANCE_PM2_NAMES,
  type MaintenancePm2Config,
  MaintenancePm2ConfigSchema,
} from './maintenance-pm2-config.ts';
import { publishReadinessSource } from './pm2-fixture-readiness.ts';

/** A writer started inside its app's stop: it serves, then says where, through the shared writer. */
const lateWriterSource = `const fs=require('node:fs');
${publishReadinessSource}
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('writer')});
publishReadiness(process.argv[1],{pid:process.pid,port:server.port});`;

/**
 * A released port is free for anyone until the release binds it, and on a host whose ephemeral
 * range starts at 1024 every concurrent test draws from the same pool: Next then exits on
 * EADDRINUSE until PM2 reports a restart loop. An address of its own removes the fixture from it.
 */
/** A pair is issued by the OS and drawn again while the web server would refuse either port. */
export function maintenancePm2Ports(
  issue: typeof issuePortPair = issuePortPair,
): ReturnType<typeof issuePortPair> {
  for (let draw = 0; draw < 64; draw += 1) {
    const pair = issue();
    if (Math.min(pair.backendPort, pair.webPort) > HIGHEST_BLOCKED_PORT) return pair;
  }
  throw new Error('No port pair above the blocked ports was issued in 64 draws');
}

function issuePortPair(): { loopback: string; backendPort: number; webPort: number } {
  const octet = () => 1 + Math.floor(Math.random() * 254);
  const loopback = `127.${octet()}.${octet()}.${octet()}`;
  const backend = Bun.serve({
    hostname: loopback,
    port: 0,
    fetch: () => new Response('reserved'),
  });
  try {
    // Both listeners stay bound until the pair is chosen, so the OS cannot reuse the first port.
    const web = Bun.serve({
      hostname: loopback,
      port: 0,
      fetch: () => new Response('reserved'),
    });
    try {
      if (!backend.port || !web.port) throw new Error('Port was not issued');
      return { loopback, backendPort: backend.port, webPort: web.port };
    } finally {
      web.stop(true);
    }
  } finally {
    backend.stop(true);
  }
}
export async function createMaintenancePm2Fixture(
  template: string,
  fault: MaintenancePm2Config['fault'],
) {
  const f = await createReleaseFixture();
  const stateRoot = path.join(f.runtimeRoot, 'state');
  await mkdir(path.join(stateRoot, 'data'), { recursive: true });
  const databaseFile = path.join(stateRoot, 'data/database.sqlite');
  const database = new Database(databaseFile);
  database.exec(
    "CREATE TABLE entries(id INTEGER PRIMARY KEY,value TEXT NOT NULL); INSERT INTO entries VALUES(1,'preserved fixture data'),(2,'second row'); CREATE TABLE migrations(name TEXT PRIMARY KEY)",
  );
  database.close();
  await cp(template, path.join(f.publisherRoot, 'web'), {
    recursive: true,
    verbatimSymlinks: true,
  });
  await appendFile(
    path.join(f.publisherRoot, '.gitignore'),
    'web/.next/cache\nweb/.next/server/route-cache\n',
  );
  const browser = fault === 'browser';
  const lateBrowser = fault === 'late-browser';
  const browserWorker = browser || lateBrowser ? await maintenanceBrowserWorker() : null;
  await writeFile(
    path.join(f.publisherRoot, 'backend.js'),
    `
const fs=require('node:fs');
const path=require('node:path');
const {Database}=require('bun:sqlite');
const state=process.env.DEVKIT_RELEASE_STATE_ROOT;
const database=new Database(path.join(state,'data/database.sqlite'),{readonly:true});
${
  browser || lateBrowser
    ? `async function startBrowser(){
const browserReady=path.join(state,'data/browser-'+process.pid+'.json');
const browserHelper=Bun.spawn([process.execPath,'-e',${JSON.stringify(browserWorker)},browserReady],{detached:true,stdin:'ignore',stdout:'ignore',stderr:'inherit'});
const browserDeadline=Date.now()+60000;
while(!fs.existsSync(browserReady)){if(Date.now()>browserDeadline)throw new Error('Browser helper did not become ready');await Bun.sleep(20);}
return browserHelper;
}
${browser ? 'const browserHelper=await startBrowser();' : ''}`
    : ''
}
const server=Bun.serve({hostname:process.argv[3],port:Number(process.argv[2]),fetch:()=>Response.json({sha:process.env.DEVKIT_RELEASE_SHA,rows:database.query('SELECT count(*) AS count FROM entries').get().count})});
process.on('SIGINT',async()=>{
 const marker=path.join(state,'data/stop-fault');
 const fault=fs.existsSync(marker)?fs.readFileSync(marker,'utf8'):'';
 if(fault==='sigkill') return;
 if(fault==='group-remains'||fault==='late-detached') {
  const ready=path.join(state,'data/orphan-ready.json');
  const child=Bun.spawn([process.execPath,'-e',${JSON.stringify(lateWriterSource)},ready],{detached:fault==='late-detached',stdout:'ignore',stderr:'ignore'});
  fs.writeFileSync(path.join(state,'data/orphan-pid'),String(child.pid));
  const deadline=Date.now()+60000;while(!fs.existsSync(ready)){if(Date.now()>deadline)throw new Error('Late writer readiness timed out');await Bun.sleep(10);}
 }
 ${lateBrowser ? "if(fault==='late-browser')await startBrowser();" : ''}
 ${browser ? "if(browserHelper.exitCode===null)browserHelper.kill('SIGTERM');await browserHelper.exited;" : ''}
 server.stop(true);database.close();process.exit(fault==='bad-exit'?1:0);
});
`,
  );
  await writeFile(
    path.join(f.publisherRoot, 'scripts/build.ts'),
    "import{appendFile}from'node:fs/promises';await appendFile(process.argv[2],'build\\n');\n",
  );
  await writeFile(
    path.join(f.publisherRoot, 'scripts/migrate.ts'),
    `
import{Database}from'bun:sqlite';import{appendFile,readFile}from'node:fs/promises';
const [file,surface,events,oldSha]=process.argv.slice(2);
if(process.env.DEVKIT_RELEASE_SHA===oldSha)process.exit(0);
if(JSON.parse(await readFile(surface,'utf8')).surface!=='active')throw new Error('Migration outside maintenance');
const db=new Database(file);
if(!db.query("SELECT name FROM migrations WHERE name='001_contract'").get()) {
 db.transaction(()=>{db.exec('ALTER TABLE entries ADD COLUMN version INTEGER NOT NULL DEFAULT 2');db.exec("INSERT INTO migrations VALUES('001_contract')")})();
 await appendFile(events,'sql-applied\\n');
}db.close();
`,
  );
  await mkdir(path.join(f.publisherRoot, 'migrations/001_contract'), { recursive: true });
  await writeFile(
    path.join(f.publisherRoot, 'migrations/001_contract/migration.sql'),
    'ALTER TABLE entries ADD COLUMN version INTEGER NOT NULL DEFAULT 2;\n',
  );
  await git(f.publisherRoot, 'add', '.');
  await git(f.publisherRoot, 'commit', '-m', 'real PM2 SQLite fixture');
  await git(f.publisherRoot, 'push');
  const oldSha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
  const stateFile = path.join(f.root, 'surface.json');
  const eventsFile = path.join(f.root, 'events');
  await writeFile(stateFile, JSON.stringify({ surface: 'inactive' }));
  await writeFile(eventsFile, '');
  const config = MaintenancePm2ConfigSchema.parse({
    ...Object.fromEntries(
      ['publisherRoot', 'repositoryRoot', 'runtimeRoot', 'environmentFile'].map(
        (name) => [name, Reflect.get(f, name)],
      ),
    ),
    stateFile,
    databaseFile,
    eventsFile,
    oldSha,
    sha: oldSha,
    fault,
    ...maintenancePm2Ports(),
    plan: {
      ...fixtureReleasePlan,
      outputs: ['backend.js', 'web'],
      processes: MAINTENANCE_PM2_NAMES,
      processOutputs: {
        'maintenance-backend': ['backend.js'],
        'maintenance-web': ['web'],
      },
      probes: ['local', 'public'],
    },
  });
  const configFile = path.join(f.root, 'config.json');
  await writeFile(configFile, JSON.stringify(config));
  return { ...f, stateRoot, config, configFile };
}
