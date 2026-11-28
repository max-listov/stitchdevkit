import { writeFile } from 'node:fs/promises';

/** A public consumer uses only process/files, with no SDK or admission implementation. */
const source = `
import {writeFile} from 'node:fs/promises';
const [entry,requestFile,resultFile,pidFile]=Bun.argv.slice(2);
if(!entry||!requestFile||!resultFile||!pidFile) throw new Error('consumer-arguments');
const stdin=await Bun.stdin.arrayBuffer();
const child=Bun.spawn([entry,'--request',requestFile,'--result',resultFile],{
  stdin:new Uint8Array(stdin),stdout:'pipe',stderr:'pipe'
});
await writeFile(pidFile,String(child.pid));
const [stdout,stderr,exitCode]=await Promise.all([
  new Response(child.stdout).arrayBuffer(),new Response(child.stderr).arrayBuffer(),child.exited
]);
await Bun.write(Bun.stdout,new Uint8Array(stdout));
await Bun.write(Bun.stderr,new Uint8Array(stderr));
process.exitCode=exitCode;
`;

export async function writePublicWorkloadConsumer(file: string) {
  await writeFile(file, source);
}
