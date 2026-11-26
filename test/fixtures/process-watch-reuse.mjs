// Ordinary disposable protocol fixture for the C3-A review. No provider, sandbox probe, process escape or token operation.
// It models Windows PID reuse: an earlier, already exited Host child with the same PID as the command that is spawned later.
import fs from 'node:fs';
const [nonce,stop,root,pid,mode='reuse']=process.argv.slice(2);
const rootTime='134080315234567891',staleTime='134080315234567892',realTime='134080315234567895';
const status={rootPid:Number(root),rootCreatedFileTime:rootTime,samples:1,elapsedMs:0,stopped:false,afterStop:false,stopNonce:null};
const emit=(type,data)=>process.stdout.write(JSON.stringify({version:1,nonce,type,data})+'\n');
const row=(p,parent,created,parentCreated,depth,firstSeenMs)=>({pid:p,parent,createdFileTime:created,parentCreatedFileTime:parentCreated,image:'node.exe',depth,firstSeenMs,
  queryOk:true,isAppContainer:true,isSandboxed:true,error:0});
emit('ready',status);
// Seen before the command exists: a direct Host child that has since exited. 'inflight': that earlier snapshot is
// delivered only after the Host took its spawn mark.
const stale=()=>emit('process',row(Number(pid),Number(root),staleTime,rootTime,1,1));
if(mode==='inflight')setTimeout(stale,100);else stale();
setTimeout(()=>{
  if(mode!=='stale-only'){
    // The real command, with the same reused PID and a later kernel creation time, and its own child.
    emit('process',row(Number(pid),Number(root),realTime,rootTime,1,400));
    emit('process',row(Number(pid)+1,Number(pid),'134080315234567896',realTime,2,401));
  }
  const timer=setInterval(()=>{
    if(!fs.existsSync(stop))return;
    clearInterval(timer);emit('complete',{...status,samples:3,elapsedMs:500,stopped:true,afterStop:true,stopNonce:fs.readFileSync(stop,'utf8')});
  },5);
},300);
