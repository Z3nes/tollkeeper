// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import { confined,safeRelative,assertUnlinked,assertNoSecrets,digest,SafeError } from '../security.ts';
import type { Inspection,RepoFile } from './types.ts';

const EXCLUDED=/^(?:\.git|\.state|\.ssh|\.aws|\.azure|\.config|\.codex|\.claude|\.kimi|\.agy|\.gemini|\.cursor|\.docker|\.npm|node_modules|vendor|target|build|dist|coverage|\.gradle|\.idea|\.vs|Binaries|Intermediate|Saved|DerivedDataCache|credentials?|secrets?|auth|tokens?)$/i;
const SENSITIVE=/(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.gitconfig|\.git-credentials|(?:auth|login|tokens?)\.json|.*(?:credentials|secrets?|private[-_]?key|access[-_]?token).*|id_rsa|id_ed25519)$/i;
const EXT=/\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|txt|java|kt|kts|xml|gradle|properties|cpp|cc|c|h|hpp|cs|cmake|uproject|uplugin|ini|yaml|yml|toml|astro|html|css|scss|py|rs|go|sh|ps1|bat|cmd)$/i;
export function repositoryPath(relative:string):void {
  safeRelative(relative);
  if(SENSITIVE.test(relative)||relative.split('/').some(p=>EXCLUDED.test(p))||/\.(?:pem|key|p12|pfx|db|sqlite|zip|exe|dll|uasset|umap)$/i.test(relative)||
    (!EXT.test(relative)&&!/(?:^|\/)(?:Dockerfile|Makefile|CMakeLists\.txt|\.gitignore)$/.test(relative)))throw new SafeError('REPOSITORY_FILE_DENIED',t("errors.REPOSITORY_FILE_DENIED"));
}
export function globMatch(pattern:string,value:string):boolean {
  let regex='';for(let i=0;i<pattern.length;i++){const c=pattern[i];if(c==='*'){if(pattern[i+1]==='*'){i++;if(pattern[i+1]==='/'){i++;regex+='(?:.*/)?';}else regex+='.*';}else regex+='[^/]*';}
    else if(c==='?')regex+='[^/]';else regex+=c.replace(/[\\^$+?.()|{}\[\]]/g,'\\$&');}
  return new RegExp('^'+regex+'$','i').test(value);
}
export function inspectRepository(root:string,limits={files:3000,fileBytes:512000,totalBytes:20000000}):Inspection {
  assertUnlinked(root);if(!path.isAbsolute(root)||!fs.statSync(root).isDirectory())throw new SafeError('REPOSITORY_ROOT_INVALID',t("errors.REPOSITORY_ROOT_INVALID"));
  if(EXCLUDED.test(path.basename(root)))throw new SafeError('REPOSITORY_ROOT_INVALID',t("errors.REPOSITORY_ROOT_INVALID.2"));
  const files:RepoFile[]=[];const content=new Map<string,string>();let totalBytes=0,excluded=0,truncated=false,visited=0;
  const walk=(relative:string,rules:{base:string;pattern:string;negate:boolean}[])=>{
    if(relative.split('/').length>32||visited>30000){truncated=true;return;}
    const folder=relative?confined(root,relative):root;
    const ignore=path.join(folder,'.gitignore');let active=[...rules];
    if(fs.existsSync(ignore)){assertUnlinked(ignore);if(fs.statSync(ignore).size>64000)throw new SafeError('IGNORE_LIMIT',t("errors.IGNORE_LIMIT"));
      const value=fs.readFileSync(ignore,'utf8');assertNoSecrets(value);
      for(let line of value.split(/\r?\n/)){line=line.trim();if(!line||line.startsWith('#'))continue;
        // Unsupported syntax is not approximated in a way that could expose an ignored file.
        if(/[\\\[\]]/.test(line))throw new SafeError('IGNORE_UNSUPPORTED',t("errors.IGNORE_UNSUPPORTED"));
        const negate=line.startsWith('!');if(negate)line=line.slice(1);active.push({base:relative,pattern:line.replace(/^\//,''),negate});}
    }
    for(const entry of fs.readdirSync(folder,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      if(++visited>30000){truncated=true;return;}
      const name=relative?relative+'/'+entry.name:entry.name;
      if(EXCLUDED.test(entry.name)||SENSITIVE.test(name)){excluded++;continue;}
      let ignored=false;
      for(const r of active){const sub=r.base?name.slice(r.base.length+1):name,p=r.pattern.replace(/\/$/,'');
        const matches=globMatch(p,sub)||(!p.includes('/')&&sub.split('/').some(segment=>globMatch(p,segment)))||globMatch(p+'/**',sub);
        if(matches)ignored=!r.negate;
      }
      if(ignored){excluded++;continue;}
      const target=confined(root,name); // Reject links/junctions rather than following them.
      const stat=fs.lstatSync(target);if(stat.isSymbolicLink()||stat.nlink>1&&!stat.isDirectory())throw new SafeError('LINK_DENIED',t("errors.LINK_DENIED.5"));
      if(entry.isDirectory()){walk(name,active);continue;}
      try{repositoryPath(name);}catch{excluded++;continue;}
      if(stat.size>limits.fileBytes||files.length>=limits.files||totalBytes+stat.size>limits.totalBytes){truncated=true;excluded++;continue;}
      let text:string;try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(fs.readFileSync(target));}catch{excluded++;continue;}if(text.includes('\0')){excluded++;continue;}assertNoSecrets(text);
      files.push({path:name,bytes:stat.size,sha256:digest(text)});totalBytes+=stat.size;content.set(name,text);
    }
  };walk('',[]);
  const paths=files.map(f=>f.path),has=(r:RegExp)=>paths.some(p=>r.test(p));
  const languages=[['TypeScript',/\.(ts|tsx)$/],['JavaScript',/\.(js|jsx|mjs|cjs)$/],['Java',/\.java$/],['C++',/\.(cpp|cc|hpp|h)$/],['C#',/\.cs$/],['Python',/\.py$/],['Rust',/\.rs$/],['Go',/\.go$/]] as const;
  const frameworks:string[]=[],buildSystems:string[]=[],testFrameworks:string[]=[],scriptNames:string[]=[];
  if(has(/\.uproject$/)){frameworks.push('Unreal Engine');buildSystems.push('UnrealBuildTool');}
  if(has(/pom\.xml$/))buildSystems.push('Maven');if(has(/(?:build|settings)\.gradle(?:\.kts)?$/))buildSystems.push('Gradle');if(has(/CMakeLists\.txt$/))buildSystems.push('CMake');
  for(const [p,text] of content)if(/(?:^|\/)package\.json$/.test(p)){
    try{const pkg=JSON.parse(text.replace(/^\uFEFF/,''));buildSystems.push('Node package scripts');for(const key of Object.keys(pkg.scripts??{}))if(/^[a-zA-Z0-9:_-]{1,80}$/.test(key))scriptNames.push(key);
      const deps={...pkg.dependencies,...pkg.devDependencies};for(const [key,label] of [['astro','Astro'],['react','React'],['next','Next.js']] as const)if(deps[key])frameworks.push(label);
      for(const [key,label] of [['vitest','Vitest'],['jest','Jest'],['@playwright/test','Playwright']] as const)if(deps[key])testFrameworks.push(label);
    }catch{throw new SafeError('MANIFEST_INVALID',t("errors.MANIFEST_INVALID"));}
  }
  if(has(/(?:Test\.java|src\/test\/)/))testFrameworks.push('Java tests (framework unverified)');
  return {files,summary:{fileCount:files.length,totalBytes,languages:languages.filter(([,r])=>has(r)).map(([v])=>v),frameworks:[...new Set(frameworks)],buildSystems:[...new Set(buildSystems)],testFrameworks:[...new Set(testFrameworks)],
    manifests:paths.filter(p=>/(?:package\.json|pom\.xml|build\.gradle(?:\.kts)?|\.uproject|CMakeLists\.txt)$/.test(p)),configuration:paths.filter(p=>/(?:config|\.ini$|\.properties$)/i.test(p)).slice(0,50),
    documentation:paths.filter(p=>/\.(md|txt)$/i.test(p)).slice(0,50),scriptNames:[...new Set(scriptNames)],truncated,excluded,sourceDigest:digest(JSON.stringify(files.map(f=>[f.path,f.sha256])))}};
}
