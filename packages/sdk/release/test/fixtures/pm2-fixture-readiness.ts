import path from 'node:path';

/** Both isolated fixture programs publish JSON through this same writer. */
export const publishReadinessSource = `function publishReadiness(file,value){
 fs.writeFileSync(file+'.pending',JSON.stringify(value));
 fs.renameSync(file+'.pending',file);
}`;

/** The native child deliberately retains its process and listener after supervisor stop. */
export function survivingChildSource(stateRoot: string): string {
  return `const fs=require('node:fs');
${publishReadinessSource}
process.on('SIGINT',()=>{});
process.on('SIGTERM',()=>{});
publishReadiness(${JSON.stringify(path.join(stateRoot, 'child-start'))},{pid:process.pid,executable:process.execPath});
const server=require('node:http').createServer((_request,response)=>response.end('child'));
server.listen(0,'127.0.0.1',()=>publishReadiness(${JSON.stringify(path.join(stateRoot, 'child.json'))},{pid:process.pid,port:server.address().port}));`;
}
