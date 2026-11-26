// Ordinary disposable protocol fixture. No provider, sandbox probe, process escape or token operation.
import fs from 'node:fs';
const [mode,nonce,stop,root,delay='0']=process.argv.slice(2);
const status={rootPid:Number(root),rootCreatedFileTime:'134080315234567891',samples:1,elapsedMs:0,stopped:false,afterStop:false,stopNonce:null};
const emit=(type,data)=>process.stdout.write(JSON.stringify({version:1,nonce,type,data})+'\n');
if(mode==='exit')process.exit(0);
if(mode==='array'){console.log('[]');process.exit(0);}
if(mode==='never'){setInterval(()=>{},1000);}
else setTimeout(()=>{
  emit('ready',status);
  if(mode==='duplicate')emit('ready',status);
  if(mode==='premature'){emit('complete',{...status,samples:2,stopped:true,afterStop:true,stopNonce:'no-host-stop-challenge'});process.exit(0);}
  const timer=setInterval(()=>{
    if(!fs.existsSync(stop))return;
    clearInterval(timer);emit('complete',{...status,samples:2,elapsedMs:1,stopped:true,afterStop:mode!=='no-final-sample',stopNonce:fs.readFileSync(stop,'utf8')});
  },5);
},Number(delay));
