import bundledChromium from '@sparticuz/chromium';
import { publishReadinessSource } from './pm2-fixture-readiness.ts';

/** A real Playwright owner survives its app only in the explicit negative control. */
export async function maintenanceBrowserWorker(): Promise<string> {
  const launch = {
    executablePath: await bundledChromium.executablePath(),
    args: bundledChromium.args.filter((argument) => argument !== '--single-process'),
    headless: true,
  };
  return `
import { chromium } from ${JSON.stringify(Bun.resolveSync('playwright', import.meta.dir))};
import * as fs from 'node:fs';
${publishReadinessSource}
const browser=await chromium.launchServer(${JSON.stringify(launch)});
const client=await chromium.connect(browser.wsEndpoint());
const page=await client.newPage();await page.goto('data:text/html,<title>native process fixture</title>');
process.on('SIGTERM',async()=>{await client.close();await browser.close();process.exit(0);});
const pid=browser.process().pid;
if(!pid)throw new Error('Playwright browser has no native PID');
const ready=process.argv.at(-1);if(!ready)throw new Error('Browser ready file missing');
const start=(pid)=>{const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');return stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]};
publishReadiness(ready,{helperPid:process.pid,helperStartId:start(process.pid),browserPid:pid,browserStartId:start(pid),wsEndpoint:browser.wsEndpoint()});
setInterval(()=>{},1000);
`;
}
