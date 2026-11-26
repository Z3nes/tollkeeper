// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import {execFileSync,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  CLI_NAME,
  PRODUCT_NAME,
  WINDOWS_APP_CONFIG_NAME,
  WINDOWS_APP_EXE,
  WINDOWS_APP_NAME,
  WINDOWS_APP_RUN_VALUE,
} from '../brand.ts';
import {PROJECT} from '../config.ts';
import {t} from '../i18n/index.ts';
import {SafeError} from '../security.ts';
import {atomicWriteJson} from './overnight-queue.ts';

export {WINDOWS_APP_NAME,WINDOWS_APP_EXE,WINDOWS_APP_CONFIG_NAME,WINDOWS_APP_RUN_VALUE};
export const WINDOWS_APP_RUN_KEY='HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

export interface DashboardInstanceState {
  pid:number;
  port:number;
  url:string;
  startedAt:string;
}

export interface RepoDiscoveryResult {
  ok:boolean;
  repoRoot:string|null;
  source:'exe-dir'|'parent-dir'|'config-file'|null;
  errorTr:string|null;
}

export interface RuntimeCheckResult {
  ok:boolean;
  nodeExecutable:string|null;
  nodeVersion:string|null;
  nodeModulesOk:boolean;
  errorCode:'NODE_MISSING'|'NODE_VERSION_UNSUPPORTED'|'DEPS_MISSING'|null;
  errorTr:string|null;
}

export function isValidRepoRoot(dir:string):boolean {
  if(!dir)return false;
  try{
    const resolved=path.resolve(dir);
    return fs.existsSync(path.join(resolved,'package.json'))&&
      fs.existsSync(path.join(resolved,'scripts','dashboard.ts'));
  }catch{
    return false;
  }
}

/**
 * Discovers the orchestrator repository root from:
 *   1) `tollkeeper.json` next to the launcher executable (`{ "repoPath": "C:\\Tools\\tollkeeper" }`),
 *   2) the executable's own directory,
 *   3) the executable's parent directory (default for `dist-app/Tollkeeper.exe`).
 */
export function findRepoRoot(exeDir:string,explicitConfigPath?:string):RepoDiscoveryResult {
  const baseDir=path.resolve(exeDir);
  const cfgPath=explicitConfigPath?path.resolve(explicitConfigPath):path.join(baseDir,WINDOWS_APP_CONFIG_NAME);

  if(fs.existsSync(cfgPath)){
    try{
      const parsed=JSON.parse(fs.readFileSync(cfgPath,'utf8')) as {repoPath?:unknown};
      if(typeof parsed?.repoPath==='string'&&parsed.repoPath.trim()){
        const candidate=path.isAbsolute(parsed.repoPath.trim())
          ?parsed.repoPath.trim()
          :path.resolve(path.dirname(cfgPath),parsed.repoPath.trim());
        if(isValidRepoRoot(candidate)){
          return {ok:true,repoRoot:path.resolve(candidate),source:'config-file',errorTr:null};
        }
        return {
          ok:false,
          repoRoot:null,
          source:null,
          errorTr:t('windowsApp.repoInvalid',{configName:WINDOWS_APP_CONFIG_NAME,product:PRODUCT_NAME,candidate}),
        };
      }
    }catch{
      return {
        ok:false,
        repoRoot:null,
        source:null,
        errorTr:t('windowsApp.configUnreadable',{configName:WINDOWS_APP_CONFIG_NAME}),
      };
    }
  }

  if(isValidRepoRoot(baseDir)){
    return {ok:true,repoRoot:baseDir,source:'exe-dir',errorTr:null};
  }

  const parentDir=path.dirname(baseDir);
  if(parentDir&&parentDir!==baseDir&&isValidRepoRoot(parentDir)){
    return {ok:true,repoRoot:parentDir,source:'parent-dir',errorTr:null};
  }

  return {
    ok:false,
    repoRoot:null,
    source:null,
    errorTr:t('windowsApp.repoNotFound',{product:PRODUCT_NAME,configName:WINDOWS_APP_CONFIG_NAME}),
  };
}

export function buildDashboardUrl(port:number,token:string):string {
  if(!Number.isInteger(port)||port<1||port>65535){
    throw new SafeError('PORT_INVALID',t("errors.PORT_INVALID")+String(port));
  }
  const cleanToken=token.trim();
  if(!cleanToken){
    throw new SafeError('TOKEN_REQUIRED',t("errors.TOKEN_REQUIRED"));
  }
  return `http://127.0.0.1:${port}/?token=${encodeURIComponent(cleanToken)}`;
}

/** Strips `?token=...` and any query secrets before writing to `.state/windows-app.log`. */
export function redactUrlToken(raw:string):string {
  return raw.replace(/([?&]token=)[^&\s]+/gi,'$1[REDACTED]');
}

export function dashboardInstanceFilePath(stateDir:string):string {
  return path.join(path.resolve(stateDir),'dashboard-instance.json');
}

export function readDashboardInstance(stateDir:string):DashboardInstanceState|null {
  const file=dashboardInstanceFilePath(stateDir);
  if(!fs.existsSync(file))return null;
  try{
    const parsed=JSON.parse(fs.readFileSync(file,'utf8')) as Partial<DashboardInstanceState>;
    if(
      typeof parsed?.pid==='number'&&Number.isSafeInteger(parsed.pid)&&parsed.pid>0&&
      typeof parsed?.port==='number'&&Number.isInteger(parsed.port)&&parsed.port>0&&parsed.port<=65535&&
      typeof parsed?.url==='string'&&parsed.url.startsWith('http://127.0.0.1:')&&
      typeof parsed?.startedAt==='string'
    ){
      return {pid:parsed.pid,port:parsed.port,url:parsed.url,startedAt:parsed.startedAt};
    }
  }catch{/* ignore corrupt instance file */}
  return null;
}

export function writeDashboardInstance(stateDir:string,instance:DashboardInstanceState):void {
  atomicWriteJson(dashboardInstanceFilePath(stateDir),instance);
}

export function removeDashboardInstance(stateDir:string,expectedPid?:number):void {
  const file=dashboardInstanceFilePath(stateDir);
  if(!fs.existsSync(file))return;
  if(expectedPid!==undefined){
    const current=readDashboardInstance(stateDir);
    if(current&&current.pid!==expectedPid)return;
  }
  try{fs.rmSync(file,{force:true});}catch{/* ignore */}
}

export function checkNodeAndDependencies(
  repoRoot:string,
  options:{nodeExecutable?:string;probeNode?:(exe:string)=>{ok:boolean;version:string|null}}={},
):RuntimeCheckResult {
  const nodeExe=options.nodeExecutable??'node';
  const probe=options.probeNode??((exe:string)=>{
    try{
      const r=spawnSync(exe,['--version'],{encoding:'utf8',windowsHide:true,timeout:5000});
      if(r.status!==0)return {ok:false,version:null};
      return {ok:true,version:r.stdout.trim()||null};
    }catch{
      return {ok:false,version:null};
    }
  });

  const probed=probe(nodeExe);
  if(!probed.ok||!probed.version){
    return {
      ok:false,
      nodeExecutable:null,
      nodeVersion:null,
      nodeModulesOk:false,
      errorCode:'NODE_MISSING',
      errorTr:t("windowsApp.1"),
    };
  }
  const m=/v?(\d+)\.(\d+)\.(\d+)/.exec(probed.version);
  if(m){
    const major=Number(m[1]),minor=Number(m[2]);
    if(major<24||(major===24&&minor<14)){
      return {
        ok:false,
        nodeExecutable:nodeExe,
        nodeVersion:probed.version,
        nodeModulesOk:false,
        errorCode:'NODE_VERSION_UNSUPPORTED',
        errorTr:t("windowsApp.2", { p0: probed.version }),
      };
    }
  }
  const nmDir=path.join(path.resolve(repoRoot),'node_modules');
  const ajvPkg=path.join(nmDir,'ajv','package.json');
  if(!fs.existsSync(nmDir)||!fs.existsSync(ajvPkg)){
    return {
      ok:false,
      nodeExecutable:nodeExe,
      nodeVersion:probed.version,
      nodeModulesOk:false,
      errorCode:'DEPS_MISSING',
      errorTr:t("windowsApp.3", { p0: repoRoot }),
    };
  }
  return {
    ok:true,
    nodeExecutable:nodeExe,
    nodeVersion:probed.version,
    nodeModulesOk:true,
    errorCode:null,
    errorTr:null,
  };
}

export async function probeDashboardHealth(
  port:number,
  timeoutMs=1500,
):Promise<{alive:boolean;activeRun:boolean}> {
  return new Promise(resolve=>{
    const req=http.get({host:'127.0.0.1',port,path:'/api/health',timeout:timeoutMs},res=>{
      const chunks:Buffer[]=[];
      res.on('data',c=>chunks.push(Buffer.isBuffer(c)?c:Buffer.from(c)));
      res.on('end',()=>{
        if(res.statusCode===200){
          try{
            const parsed=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {ok?:boolean;activeRun?:boolean};
            if(parsed?.ok===true){
              resolve({alive:true,activeRun:parsed.activeRun===true});
              return;
            }
          }catch{/* ignore */}
        }
        resolve({alive:false,activeRun:false});
      });
    });
    req.on('error',()=>resolve({alive:false,activeRun:false}));
    req.on('timeout',()=>{req.destroy();resolve({alive:false,activeRun:false});});
  });
}

export async function waitForDashboardReady(
  port:number,
  options:{
    timeoutMs?:number;
    pollIntervalMs?:number;
    probe?:(port:number)=>Promise<{alive:boolean;activeRun:boolean}>;
    isExited?:()=>boolean;
  }={},
):Promise<{ready:boolean;reason:'ready'|'exited'|'timeout'}> {
  const timeoutMs=options.timeoutMs??15_000;
  const pollMs=options.pollIntervalMs??150;
  const probe=options.probe??probeDashboardHealth;
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<=deadline){
    if(options.isExited?.())return {ready:false,reason:'exited'};
    const health=await probe(port);
    if(health.alive)return {ready:true,reason:'ready'};
    await new Promise(r=>setTimeout(r,pollMs));
  }
  return {ready:false,reason:'timeout'};
}

/** Generates a crisp 32x32 32-bit RGBA Windows `.ico` file programmatically (zero external dependencies). */
export function generateAppIconIco(outPath:string):void {
  const W=32,H=32;
  const xorSize=W*H*4;
  const andRowBytes=Math.ceil(W/32)*4;
  const andSize=andRowBytes*H;
  const dibHeaderSize=40;
  const imageSize=dibHeaderSize+xorSize+andSize;

  const buf=Buffer.alloc(6+16+imageSize);
  // ICONDIR
  buf.writeUInt16LE(0,0); // reserved
  buf.writeUInt16LE(1,2); // type = ICO
  buf.writeUInt16LE(1,4); // count = 1
  // ICONDIRENTRY
  buf.writeUInt8(W,6);
  buf.writeUInt8(H,7);
  buf.writeUInt8(0,8); // palette
  buf.writeUInt8(0,9); // reserved
  buf.writeUInt16LE(1,10); // planes
  buf.writeUInt16LE(32,12); // bpp
  buf.writeUInt32LE(imageSize,14);
  buf.writeUInt32LE(22,18); // offset

  // BITMAPINFOHEADER
  let o=22;
  buf.writeUInt32LE(dibHeaderSize,o);
  buf.writeInt32LE(W,o+4);
  buf.writeInt32LE(H*2,o+8); // height * 2 (XOR + AND)
  buf.writeUInt16LE(1,o+12); // planes
  buf.writeUInt16LE(32,o+14); // bitCount
  buf.writeUInt32LE(0,o+16); // BI_RGB
  buf.writeUInt32LE(xorSize+andSize,o+20);
  o+=dibHeaderSize;

  // Draw rounded dark-slate square with cyan/emerald orchestrator hub nodes (BGRA, bottom-up)
  const nodes:[number,number,number][]=[
    [16,10,3.2], // top CEO node
    [10,22,2.8], // bottom-left Worker node
    [22,22,2.8], // bottom-right Reviewer node
  ];
  const distSeg=(px:number,py:number,x1:number,y1:number,x2:number,y2:number)=>{
    const dx=x2-x1,dy=y2-y1,len2=dx*dx+dy*dy;
    const t=len2===0?0:Math.max(0,Math.min(1,((px-x1)*dx+(py-y1)*dy)/len2));
    return Math.hypot(px-(x1+t*dx),py-(y1+t*dy));
  };

  for(let y=H-1;y>=0;y--){
    for(let x=0;x<W;x++){
      // Rounded rectangle mask (radius 6)
      const rx=Math.max(0,Math.abs(x-15.5)-10);
      const ry=Math.max(0,Math.abs(y-15.5)-10);
      const outside=Math.hypot(rx,ry)>5.5;
      let r=0,g=0,b=0,a=0;
      if(!outside){
        // Deep slate background (#0f172a -> #1e293b subtle gradient)
        r=15+Math.round((y/H)*15);
        g=23+Math.round((y/H)*18);
        b=42+Math.round((y/H)*17);
        a=255;
        // Connecting edges between the 3 orchestrator nodes
        const e1=distSeg(x,y,16,10,10,22);
        const e2=distSeg(x,y,16,10,22,22);
        const e3=distSeg(x,y,10,22,22,22);
        if(Math.min(e1,e2,e3)<=1.35){
          r=56;g=189;b=248; // sky-400
        }
        // Highlight nodes
        for(let i=0;i<nodes.length;i++){
          const [nx,ny,nr]=nodes[i];
          if(Math.hypot(x-nx,y-ny)<=nr){
            if(i===0){r=52;g=211;b=153;} // emerald-400 CEO
            else{r=125;g=211;b=252;} // sky-300 Worker/Reviewer
          }
        }
      }
      buf[o++]=b;
      buf[o++]=g;
      buf[o++]=r;
      buf[o++]=a;
    }
  }
  fs.mkdirSync(path.dirname(path.resolve(outPath)),{recursive:true});
  fs.writeFileSync(outPath,buf);
}

export function findCscExecutable():string|null {
  if(process.platform!=='win32')return null;
  const win=process.env.SystemRoot??'C:\\Windows';
  const candidates=[
    path.join(win,'Microsoft.NET','Framework64','v4.0.30319','csc.exe'),
    path.join(win,'Microsoft.NET','Framework','v4.0.30319','csc.exe'),
  ];
  for(const c of candidates){
    if(fs.existsSync(c))return c;
  }
  return null;
}

export function windowsAppOutputDir(projectRoot:string=PROJECT):string {
  return path.join(path.resolve(projectRoot),'dist-app');
}

export function windowsAppExePath(projectRoot:string=PROJECT):string {
  return path.join(windowsAppOutputDir(projectRoot),WINDOWS_APP_EXE);
}

export function buildWindowsApp(projectRoot:string=PROJECT):{exePath:string;iconPath:string;configPath:string;sizeBytes:number} {
  const csc=findCscExecutable();
  if(!csc){
    throw new SafeError('CSC_MISSING',t("errors.CSC_MISSING"));
  }
  const root=path.resolve(projectRoot);
  const srcCs=path.join(root,'tools','windows-app','TollkeeperLauncher.cs');
  if(!fs.existsSync(srcCs)){
    throw new SafeError('SOURCE_MISSING','Launcher source not found: '+srcCs);
  }
  const outDir=windowsAppOutputDir(root);
  fs.mkdirSync(outDir,{recursive:true});
  const iconPath=path.join(outDir,`${CLI_NAME}.ico`);
  const exePath=path.join(outDir,WINDOWS_APP_EXE);
  const configPath=path.join(outDir,WINDOWS_APP_CONFIG_NAME);

  generateAppIconIco(iconPath);

  const res=spawnSync(csc,[
    '/nologo',
    '/optimize+',
    '/target:winexe',
    `/out:${exePath}`,
    `/win32icon:${iconPath}`,
    '/r:System.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    srcCs,
  ],{encoding:'utf8',windowsHide:true,timeout:60_000});

  if(res.status!==0||!fs.existsSync(exePath)){
    throw new SafeError('APP_BUILD_FAILED',t('windowsApp.buildFailed',{exe:WINDOWS_APP_EXE,status:String(res.status),detail:(res.stdout+'\n'+res.stderr).trim().slice(0,400)}));
  }

  // Copy i18n catalogs next to the exe so the C# launcher reads the same JSON source of truth.
  const i18nOut=path.join(outDir,'i18n');
  fs.mkdirSync(i18nOut,{recursive:true});
  for(const lang of ['en','tr']){
    const srcJson=path.join(root,'src','i18n',`${lang}.json`);
    if(fs.existsSync(srcJson)){
      fs.copyFileSync(srcJson,path.join(i18nOut,`${lang}.json`));
    }
  }

  atomicWriteJson(configPath,{repoPath:root});
  const sizeBytes=fs.statSync(exePath).size;
  return {exePath,iconPath,configPath,sizeBytes};
}

/** Per-user HKCU Run key autostart check (never HKLM, never requires admin). */
export function getWindowsAutostartStatus():{supported:boolean;enabled:boolean;value:string|null} {
  if(process.platform!=='win32')return {supported:false,enabled:false,value:null};
  const win=process.env.SystemRoot??'C:\\Windows';
  const regExe=path.join(win,'System32','reg.exe');
  try{
    const out=execFileSync(regExe,['query',WINDOWS_APP_RUN_KEY,'/v',WINDOWS_APP_RUN_VALUE],{encoding:'utf8',windowsHide:true,timeout:5000});
    const m=/REG_SZ\s+(.+)$/m.exec(out);
    const val=m?m[1].trim():null;
    return {supported:true,enabled:!!val,value:val};
  }catch{
    return {supported:true,enabled:false,value:null};
  }
}

export function setWindowsAutostart(enabled:boolean,projectRoot:string=PROJECT):{enabled:boolean;value:string|null} {
  if(process.platform!=='win32'){
    throw new SafeError('PLATFORM_UNSUPPORTED',t("errors.PLATFORM_UNSUPPORTED"));
  }
  const win=process.env.SystemRoot??'C:\\Windows';
  const regExe=path.join(win,'System32','reg.exe');
  if(!enabled){
    spawnSync(regExe,['delete',WINDOWS_APP_RUN_KEY,'/v',WINDOWS_APP_RUN_VALUE,'/f'],{encoding:'utf8',windowsHide:true,timeout:5000});
    return {enabled:false,value:null};
  }
  const exePath=windowsAppExePath(projectRoot);
  if(!fs.existsSync(exePath)){
    throw new SafeError('APP_NOT_BUILT',t('windowsApp.notBuilt',{exe:WINDOWS_APP_EXE}));
  }
  const regVal=`"${exePath}"`;
  const r=spawnSync(regExe,['add',WINDOWS_APP_RUN_KEY,'/v',WINDOWS_APP_RUN_VALUE,'/t','REG_SZ','/d',regVal,'/f'],{encoding:'utf8',windowsHide:true,timeout:5000});
  if(r.status!==0){
    throw new SafeError('AUTOSTART_FAILED','Failed to write Windows autostart registry entry.');
  }
  return {enabled:true,value:regVal};
}

/** Creates per-user Desktop and Start Menu shortcuts without admin rights. */
export function createWindowsShortcuts(projectRoot:string=PROJECT):{desktop:string;startMenu:string} {
  if(process.platform!=='win32'){
    throw new SafeError('PLATFORM_UNSUPPORTED','Shortcut creation is only supported on Windows.');
  }
  const exePath=windowsAppExePath(projectRoot);
  if(!fs.existsSync(exePath)){
    throw new SafeError('APP_NOT_BUILT',t('windowsApp.notBuilt',{exe:WINDOWS_APP_EXE}));
  }
  const outDir=windowsAppOutputDir(projectRoot);
  const iconPath=path.join(outDir,`${CLI_NAME}.ico`);
  const win=process.env.SystemRoot??'C:\\Windows';
  const ps=path.join(win,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const lnkName=`${PRODUCT_NAME}.lnk`;
  const desc=t('windowsApp.shortcutDesc',{product:PRODUCT_NAME}).replace(/"/g,'`"');
  const script=[
    '$WshShell = New-Object -ComObject WScript.Shell',
    '$Desktop = [Environment]::GetFolderPath("Desktop")',
    `$StartMenu = Join-Path ([Environment]::GetFolderPath("Programs")) "${lnkName}"`,
    `$DesktopLink = Join-Path $Desktop "${lnkName}"`,
    'foreach ($lnkPath in @($DesktopLink, $StartMenu)) {',
    '  $sc = $WshShell.CreateShortcut($lnkPath)',
    `  $sc.TargetPath = '${exePath.replace(/'/g,"''")}'`,
    `  $sc.WorkingDirectory = '${outDir.replace(/'/g,"''")}'`,
    `  $sc.IconLocation = '${(fs.existsSync(iconPath)?iconPath:exePath).replace(/'/g,"''")},0'`,
    `  $sc.Description = "${desc}"`,
    '  $sc.Save()',
    '}',
    'Write-Output $DesktopLink',
    'Write-Output $StartMenu',
  ].join('\n');
  const r=spawnSync(ps,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',windowsHide:true,timeout:15_000});
  if(r.status!==0){
    throw new SafeError('SHORTCUT_FAILED',t("errors.SHORTCUT_FAILED")+(r.stderr||r.stdout).trim().slice(0,300));
  }
  const lines=r.stdout.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  return {desktop:lines[0]??'',startMenu:lines[1]??''};
}
