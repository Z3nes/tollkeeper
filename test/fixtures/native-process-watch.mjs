// Synthetic tree only. Readiness travels from the grandchild to the root; stdin EOF closes the tree from the root down.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const depth=Number(process.argv[2]);
if(!Number.isInteger(depth)||depth<0||depth>2)throw new Error('Invalid fixture depth');
const ended=once(process.stdin,'end');process.stdin.resume();
if(depth===2){
  process.stdout.write(JSON.stringify([process.pid])+'\n');
  await ended;
}else{
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url),String(depth+1)],{stdio:['pipe','pipe','ignore'],windowsHide:true});
  const closed=once(child,'close'),lines=createInterface({input:child.stdout});
  child.stdin.on('error',()=>{process.exitCode=1;});
  const [line]=await Promise.race([once(lines,'line'),closed.then(()=>{throw new Error('Fixture child exited before readiness');})]);
  process.stdout.write(JSON.stringify([process.pid,...JSON.parse(line)])+'\n');
  await ended;child.stdin.end();
  const [code,signal]=await closed;
  if(code!==0||signal!==null)process.exitCode=1;
  lines.close();
}
