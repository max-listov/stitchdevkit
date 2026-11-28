import { expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  publishReadinessSource,
  survivingChildSource,
} from './fixtures/pm2-fixture-readiness.ts';

const temporaryRoot = temporaryRoots();

test('a reader never sees an unfinished native child readiness marker', async () => {
  const root = await temporaryRoot('pm2-child-ready-');
  const node = Bun.which('node');
  if (!node) throw new Error('Native child requires Node');
  const files = ['child-start', 'child.json'].map((name) => path.join(root, name));
  const source = `
const fs=require('node:fs');
const assert=require('node:assert/strict');
const files=${JSON.stringify(files)};
const write=fs.writeFileSync,rename=fs.renameSync;
let writes=0;
// Force the exact reader window: the writer has opened/truncated its destination,
// but has not written any bytes. Publication must still be invisible here.
fs.writeFileSync=(file,value)=>{
 const target=files.find(name=>file===name||file===name+'.pending');
 if(!target) return write(file,value);
 const fd=fs.openSync(file,'w');
 try {assert.equal(fs.existsSync(target),false,'readiness visible before JSON write');write(fd,value);writes++;}
 finally {fs.closeSync(fd);}
};
fs.renameSync=(from,to)=>{
 rename(from,to);
 const value=JSON.parse(fs.readFileSync(to,'utf8'));
 assert.equal(value.pid,process.pid);
 assert.ok(process.listenerCount('SIGINT')>0);
 assert.ok(process.listenerCount('SIGTERM')>0);
 if(to===files[1]) require('node:http').get('http://127.0.0.1:'+value.port,response=>{
  let body='';response.on('data',part=>body+=part);response.on('end',()=>{
   assert.equal(response.statusCode,200);assert.equal(body,'child');assert.equal(writes,2);
   console.log('COMPLETE_CHILD_READY_AND_LISTENING');process.exit(0);
  });
 }).on('error',cause=>{throw cause;});
};
eval(${JSON.stringify(survivingChildSource(root))});
`;
  const result = await runProcess([node, '--eval', source], root, { timeoutMs: 10_000 });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('COMPLETE_CHILD_READY_AND_LISTENING');
});

test('a restarted fixture keeps complete earlier readiness visible until its successor is published', async () => {
  const root = await temporaryRoot('pm2-restarted-ready-');
  const node = Bun.which('node');
  if (!node) throw new Error('Native fixture requires Node');
  const file = path.join(root, 'backend-ready');
  const result = await runProcess(
    [
      node,
      '--eval',
      `const fs=require('node:fs'),assert=require('node:assert/strict');
const file=${JSON.stringify(file)},previous={pid:1,sha:'previous'},next={pid:2,sha:'next'};
fs.writeFileSync(file,JSON.stringify(previous));
const write=fs.writeFileSync;
fs.writeFileSync=(target,value)=>{
 const fd=fs.openSync(target,'w');
 try {assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),previous);write(fd,value);}
 finally {fs.closeSync(fd);}
};
${publishReadinessSource}
publishReadiness(file,next);
assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),next);
console.log('COMPLETE_SUCCESSOR_READY');`,
    ],
    root,
  );
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('COMPLETE_SUCCESSOR_READY');
});
