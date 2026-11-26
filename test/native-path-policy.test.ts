// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * One path policy at every native boundary (grant, CEO decision, Host change classification of what a native Worker
 * left on disk, delivery). Adversarial names are written with \u escapes only; this file contains no invisible
 * characters. Grant-driven cases use scripted sessions; no model, CLI or network is involved.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {PROJECT,defaults} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import type {QuotaSnapshot} from '../src/types.ts';
import {recordQualification} from '../src/providers/versions.ts';
import {aliasKey,assertPattern,pathNameProblem,windowsAliasProblem} from '../src/native/path-policy.ts';
import {validateNativeGrant} from '../src/native/grant.ts';
import type {NativeGrant} from '../src/native/grant.ts';
import {parseCeoDecision,validateCeoDecision} from '../src/native/ceo-decision.ts';
import type {CeoDecision,TaskProposal} from '../src/native/ceo-decision.ts';
import {assessChanges} from '../src/native/changes.ts';
import type {ChangeScope} from '../src/native/changes.ts';
import {buildManifest,removeTree} from '../src/native/manifest.ts';
import {executeGrantTask,NativeGrantState} from '../src/native/grant-runner.ts';
import type {GrantTaskRuntime} from '../src/native/grant-runner.ts';
import {NativeEventCollector} from '../src/native/exec-events.ts';
import type {NativeSessionRequest,NativeSessionResult} from '../src/native/session.ts';
import type {RepoFile} from '../src/repository/types.ts';

const NOW=Date.parse('2026-12-03T12:00:00.000Z'),SHA='a'.repeat(64),B='b'.repeat(64),THREAD='22222222-2222-4222-8222-222222222222';
const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
const file=(p:string,sha256=SHA,bytes=1):RepoFile=>({path:p,sha256,bytes});
const scope=(o:Partial<ChangeScope>={}):ChangeScope=>({paths:['**'],deletePaths:['**'],maxFiles:100,maxTotalBytes:100000,...o});
const reasons=(before:RepoFile[],after:RepoFile[],s=scope())=>{const a=assessChanges(before,after,s);
  return Object.fromEntries([...a.accepted.map(c=>[c.path,'accepted']),...a.rejected.map(c=>[c.path,c.reason])]);};

/** Ordinary names of several scripts. Every boundary must accept them. */
const LEGIT=['src/\u0130stanbul.mjs','src/\u0131\u011f\u00fc\u015f\u00f6\u00e7.md','src/\u011e\u00dc\u015e\u0130\u00d6\u00c7.md','src/stra\u00dfe.txt',
  'src/caf\u00e9.mjs','src/\u0436/\u0444\u0430\u0439\u043b.mjs','src/\u754c/\u6587\u4ef6.md','src/emoji-\u{1F680}.md','src/with space.md',
  'src/\u0645\u0631\u062d\u0628\u0627.txt','src/file~.txt','src/v1~beta.txt','src/console.mjs','src/com10.txt','src/auxiliary.mjs','src/notes~2026.md'];
/** Names every boundary must refuse, with the expected classifier reason. */
const BAD:[string,string][]=[
  ['src/cafe\u0301.mjs','unsafe-name'],          // NFD spelling of an NFC name: a different NTFS file that looks the same
  ['src/visible\u202egnp.mjs','unsafe-name'],     // right-to-left override
  ['src/a\u2066b\u2069.mjs','unsafe-name'],       // isolate
  ['src/a\u200eb.mjs','unsafe-name'],             // left-to-right mark
  ['src/a\u061cb.mjs','unsafe-name'],             // Arabic letter mark
  ['src/a\u200bb.mjs','unsafe-name'],             // zero-width space
  ['src/a\u200db.mjs','unsafe-name'],             // zero-width joiner
  ['src/\ufeffa.mjs','unsafe-name'],              // byte order mark
  ['src/a\u00adb.mjs','unsafe-name'],             // soft hyphen
  ['src/a\u2060b.mjs','unsafe-name'],             // word joiner
  ['src/a\u{E0041}.mjs','unsafe-name'],           // tag character
  ['src/a\u00a0b.mjs','unsafe-name'],             // no-break space
  ['src/a\u3000b.mjs','unsafe-name'],             // ideographic space
  ['src/a\u2028b.mjs','unsafe-name'],             // line separator
  ['src/a\ue000.mjs','unsafe-name'],              // private use
  ['src/a\u0378.mjs','unsafe-name'],              // unassigned
  ['src/a\ufffd.mjs','unsafe-name'],              // replacement character: an undecodable on-disk name
  ['src/\u03c2.mjs','unsafe-name'],               // final sigma: RegExp i equals it to sigma, NTFS does not
  ['src/\u00b5.mjs','unsafe-name'],               // micro sign
  ['src/\u01c5.mjs','unsafe-name'],               // titlecase digraph
  ['src/\u1e9e.mjs','unsafe-name'],               // capital sharp s
  ['src/\u{10400}.mjs','unsafe-name'],            // cased letter outside the BMP
  ['src/\u212a.mjs','unsafe-name'],               // KELVIN SIGN (not NFC)
  ['src/\u2126.mjs','unsafe-name'],               // OHM SIGN (not NFC)
  ['src/PROGRA~1/x.mjs','unsafe-name'],           // 8.3 short-name alias
  ['src/abcdef~1.txt','unsafe-name'],
  ['src/com\u00b9.log','unsafe-name'],            // Windows treats superscript digits as device numbers
  ['src/LPT\u00b3','unsafe-name'],
  ['src/conin$','unsafe-name'],['src/CONOUT$.txt','unsafe-name'],['src/clock$','unsafe-name'],['src/con .txt','unsafe-name'],
  ['src/CON.txt','unsafe-path'],['src/nul','unsafe-path'],     // classic devices: already refused by safeRelative
  ['src/a:stream','unsafe-path'],['src/trailing.','unsafe-path'],['src/a\b.mjs','unsafe-path'],
];

const grantValue=(over:(g:NativeGrant)=>void=()=>{}):NativeGrant=>{const g:NativeGrant={version:1,kind:'native-grant',goal:'Path policy at every native boundary.',
  repository:{source:'D:\\synthetic-source'},scope:{paths:['src/**','test/**'],deletePaths:[],protectedPaths:['src/secret/**'],maxFiles:6,maxTotalBytes:65536},
  commands:[{id:'check',argv:['{node}','--test'],expectExit:0,timeoutMs:1000}],requiredCommands:['check'],
  models:['ceo','worker','reviewer'].map(role=>({role:role as 'ceo'|'worker'|'reviewer',model:'gpt-6.1-sol',efforts:['low']})),
  limits:{maxTasks:4,maxTaskSessions:8,maxCeoSessions:4,maxRepairsPerTask:0,maxFollowUpsPerTask:0,maxConcurrentSessions:1,sessionTimeoutMs:5000,ceoTimeoutMs:5000},
  review:{required:false},quota:{minRemainingPercent:20},capabilities:{persistentWorkerSessions:false,ceoResearch:false,commandNetwork:false,paidApi:false,gitCommit:false,gitPush:false,publish:false,deploy:false,applyToRepository:false}};
  over(g);return g;};
const proposal=(paths:string[]):TaskProposal=>({key:'notes',objective:'Write notes.',dependsOn:[],scope:{paths,deletePaths:[],maxFiles:6,maxTotalBytes:65536},
  worker:{model:'gpt-6.1-sol',effort:'low'},review:null,verification:['check'],limits:{maxRepairs:0,maxReviews:0},persistentWorker:false,commandNetwork:false,rationale:'Bounded.'});
const plan=(p:TaskProposal):CeoDecision=>({kind:'plan',summary:'Write notes.',tasks:[p],followUp:null,escalation:null});
const decisionAccepted=(paths:string[])=>{const parsed=parseCeoDecision(JSON.stringify(plan(proposal(paths))));
  return parsed.ok&&validateCeoDecision(parsed.decision,grantValue(),{tasks:[],taskSessionsCommitted:0,ceoSessionsUsed:1}).ok;};

test('legitimate Unicode names pass every boundary: grant, decision, classifier and name policy agree',()=>{
  for(const name of LEGIT){
    assert.equal(pathNameProblem(name),null,name);
    assert.doesNotThrow(()=>assertPattern(name),name);
    assert.doesNotThrow(()=>validateNativeGrant(grantValue(g=>{g.scope.paths=[name];})),name);
    assert.equal(decisionAccepted([name]),true,name);
    assert.deepEqual(reasons([],[file(name)],scope({paths:['src/**']})),{[name]:'accepted'},name);
  }
  assert.equal(assessChanges([],LEGIT.map(n=>file(n)),scope({paths:['src/**']})).ok,true,'all of them together, no false collision');
});

test('dangerous names are refused at authorization (grant, decision) and at delivery (classifier) with fixed reasons',()=>{
  for(const [name,reason] of BAD){
    assert.throws(()=>assertPattern(name),code('PATTERN_INVALID'),name);
    assert.throws(()=>validateNativeGrant(grantValue(g=>{g.scope.paths=[name];})),(e:unknown)=>code('PATTERN_INVALID')(e)||code('GRANT_INVALID')(e),name);
    assert.equal(decisionAccepted([name]),false,name);
    for(const before of [[],[file(name,B)]]){
      const a=assessChanges(before,[file(name)],scope());
      assert.deepEqual(a.rejected.map(c=>c.reason),[reason],name);assert.equal(a.ok,false);
    }
    // A deletion of such a file is not authorized either.
    assert.deepEqual(assessChanges([file(name)],[],scope()).rejected.map(c=>c.reason),[reason],'delete '+name);
  }
  assert.equal(windowsAliasProblem('longname~1'),null,'too long to be an 8.3 short name');
  assert.equal(windowsAliasProblem('ABCDEFG~1'),null,'base plus ~N longer than eight characters');
  assert.equal(windowsAliasProblem('ABCDEF~1.TXT'),'short-name alias');
});

test('the Worker cannot hide a dangerous name behind an otherwise valid change, a valid scope or a valid grant',()=>{
  const after=[file('src/ok.mjs'),...BAD.filter(([,r])=>r==='unsafe-name').map(([n])=>file(n))];
  const a=assessChanges([],after,scope({paths:['src/**']}));
  assert.equal(a.ok,false);assert.deepEqual(a.accepted.map(c=>c.path),['src/ok.mjs']);
  assert(a.rejected.every(c=>c.reason==='unsafe-name'));
});

test('collisions use one alias key: case, NFC/NFD, compatibility forms, ignorables, file versus directory, final sigma',()=>{
  // A new name that collides with an unchanged one: only the changed member is rejected; the unchanged entry is not a change.
  const pairs:[string,string][]=[
    ['src/caf\u00e9.mjs','src/cafe\u0301.mjs'],      // NFC created beside an NFD original
    ['src/fi.mjs','src/\ufb01.mjs'],                  // ligature
    ['src/\uff41pp.mjs','src/app.mjs'],               // fullwidth a
    ['src/ab.mjs','src/a\u200bb.mjs'],                // invisible character in the existing name
    ['src/i\u0307.mjs','src/\u0130.mjs'],             // i + combining dot versus capital dotted I
    ['src/README.md','src/Readme.md'],                // plain case
    ['src/\u03bf\u03b4\u03bf\u03c3','src/\u039f\u0394\u039f\u03a3'], // final capital sigma (String#toLowerCase makes it a final sigma)
  ];
  for(const [created,existing] of pairs){
    const r=reasons([file(existing)],[file(existing),file(created)]);
    assert.equal(r[created],'case-collision',created+' beside '+existing);assert.equal(r[existing],undefined);
    assert.equal(aliasKey(created),aliasKey(existing));
  }
  // Directory level: the same directory spelled two ways, including the final-sigma case the old toLowerCase key missed.
  const dirs=reasons([file('src/\u0391\u03a3/x.md')],[file('src/\u0391\u03a3/x.md'),file('src/\u03b1\u03c3/y.md')]);
  assert.deepEqual(dirs,{'src/\u03b1\u03c3/y.md':'case-collision'});
  const folded=(p:string)=>p.toLowerCase();assert.notEqual(folded('src/\u0391\u03a3'),folded('src/\u03b1\u03c3'),'the previous key (String#toLowerCase) did not see this collision');
  // A file and a directory with one key are one entry.
  assert.deepEqual(reasons([file('src/a')],[file('src/a'),file('src/A/b.mjs')]),{'src/A/b.mjs':'case-collision'});
  assert.deepEqual(reasons([],[file('src/ab'),file('src/a\u200bb/x.mjs')]),{'src/ab':'case-collision','src/a\u200bb/x.mjs':'unsafe-name'});
  // Distinct letters stay distinct: no false collision for Turkish dotless/dotted i or for s and s-cedilla.
  assert.equal(assessChanges([],[file('src/\u0131.md'),file('src/i.md'),file('src/ku\u015f.md'),file('src/kus.md')],scope()).ok,true);
});

test('renames: case-only, normalization-only and look-alike renames are rejected; an ordinary rename needs delete permission',()=>{
  assert.deepEqual(reasons([file('src/Readme.md')],[file('src/README.md')]),{'src/Readme.md':'case-collision','src/README.md':'accepted'});
  assert.deepEqual(reasons([file('src/caf\u00e9.md')],[file('src/cafe\u0301.md')]),{'src/caf\u00e9.md':'case-collision','src/cafe\u0301.md':'unsafe-name'});
  assert.equal(assessChanges([file('src/app.md')],[file('src/\uff41pp.md')],scope()).ok,false,'a rename to a look-alike is not accepted');
  assert.deepEqual(reasons([file('src/app.md')],[file('src/\uff41pp.md')]),{'src/app.md':'case-collision','src/\uff41pp.md':'accepted'});
  assert.deepEqual(reasons([file('src/old.md')],[file('src/new.md')],scope({paths:['src/**'],deletePaths:[]})),{'src/old.md':'delete-not-allowed','src/new.md':'accepted'});
  assert.deepEqual(reasons([file('src/old.md')],[file('src/\u0130stanbul.md')],scope({paths:['src/**'],deletePaths:['src/**']})),{'src/old.md':'accepted','src/\u0130stanbul.md':'accepted'});
});

test('grant protected paths are enforced on delivered changes: mixed case, look-alikes, ignorables and deletes',()=>{
  const s=scope({paths:['src/**'],deletePaths:['src/**'],protectedPaths:['src/secret/**']});
  for(const p of ['src/secret/key.mjs','SRC/Secret/KEY.mjs','src/SECRET/new.mjs','src/\uff53ecret/key.mjs','src/secret\u200b/key.mjs','src/s\u00adecret/key.mjs'])
    assert.deepEqual(reasons([],[file(p)],s),{[p]:'protected-path'},p);
  assert.deepEqual(reasons([file('src/secret/key.mjs')],[],s),{'src/secret/key.mjs':'protected-path'});
  assert.deepEqual(reasons([file('src/secret/key.mjs')],[file('src/secret/key.mjs',B)],s),{'src/secret/key.mjs':'protected-path'});
  // The short name of a protected directory cannot be resolved without the disk: it is refused as an alias, never accepted.
  assert.deepEqual(reasons([],[file('src/SECRET~1/key.mjs')],s),{'src/SECRET~1/key.mjs':'unsafe-name'});
  // Neighbours of a protected path are ordinary files.
  assert.deepEqual(reasons([],[file('src/secrets.mjs'),file('src/secretary/a.mjs'),file('src/s\u0131cret/a.mjs')],s),
    {'src/secrets.mjs':'accepted','src/secretary/a.mjs':'accepted','src/s\u0131cret/a.mjs':'accepted'});
  // Without protectedPaths (N3/N4 callers) the accepted semantics are unchanged.
  assert.deepEqual(reasons([],[file('src/secret/key.mjs')],scope({paths:['src/**']})),{'src/secret/key.mjs':'accepted'});
});

test('the classifier refuses scope patterns the grant and decision validators would refuse',()=>{
  for(const bad of ['src/a\u202e/**','src/../x','src/PROGRA~1/**','[abc]','src/cafe\u0301.mjs','C:/x','src/**x'])
    for(const s of [scope({paths:[bad]}),scope({deletePaths:[bad]}),scope({protectedPaths:[bad]})])assert.throws(()=>assessChanges([],[],s),code('CHANGE_INPUT_INVALID'),bad);
  for(const s of [scope({paths:['.git/**']}),scope({deletePaths:['.git/**']})])
    assert.throws(()=>assessChanges([],[],s),code('CHANGE_INPUT_INVALID'));
  assert.equal(reasons([],[file('.git/config')],scope({protectedPaths:['.git/**']}))['.git/config'],'protected-path');
  assert.throws(()=>assessChanges([],[],scope({protectedPaths:'src/**' as unknown as string[]})),code('CHANGE_INPUT_INVALID'));
  assert.throws(()=>assessChanges([],[],scope({paths:Array(150).fill('src/**'),protectedPaths:Array(51).fill('src/secret/**')})),code('CHANGE_INPUT_INVALID'));
  // Scope matching stays exact: a look-alike of an allowed literal path is not in scope.
  assert.deepEqual(reasons([],[file('src/i\u0307.mjs')],scope({paths:['src/\u0130.mjs']})),{'src/i\u0307.mjs':'out-of-scope'});
});

test('classification is independent of manifest order',()=>{
  const before=[file('src/Readme.md'),file('src/caf\u00e9.md'),file('src/old.md')];
  const after=[file('src/README.md'),file('src/cafe\u0301.md'),file('src/\u0130.md'),file('src/i\u0307.md'),file('src/ok.md'),file('src/a\u202e.md')];
  const expected=assessChanges(before,after,scope());
  for(let i=0;i<12;i++){const b=[...before],a=[...after];for(const arr of [b,a])for(let j=arr.length-1;j>0;j--){const k=(i*7+j*3)%(j+1);[arr[j],arr[k]]=[arr[k],arr[j]];}
    assert.deepEqual(assessChanges(b,a,scope()),expected);}
});

// ----- On disk: what NTFS actually does with these names, read back by the Host's own manifest. -----
function scratch(){const parent=path.join(PROJECT,'.state','tests');fs.mkdirSync(parent,{recursive:true});const root=fs.mkdtempSync(path.join(parent,'path-policy-'));
  return {root,clean:()=>{assert(path.resolve(root).startsWith(path.resolve(parent)+path.sep));removeTree(root);}};}
const put=(root:string,rel:string,content='x')=>{const full=path.join(root,...rel.split('/'));fs.mkdirSync(path.dirname(full),{recursive:true});fs.writeFileSync(full,content);};

test('on disk: case aliases resolve to the existing spelling, distinct spellings are classified, legitimate names are accepted',()=>{
  const {root,clean}=scratch();
  try{
    const ws=path.join(root,'ws');put(ws,'src/readme.md','v1');put(ws,'src/caf\u00e9.md','n');put(ws,'src/longdirectoryname/keep.md','k');
    const baseline=buildManifest(ws);
    put(ws,'SRC/README.MD','v2');                                   // the existing file, through another case
    put(ws,'src/cafe\u0301.md','d');                                // a second, NFD file beside the NFC one
    put(ws,'src/\u0130stanbul-\u0131\u011f\u00fc\u015f\u00f6\u00e7.md','t');put(ws,'src/\u0436/\u0444\u0430\u0439\u043b.md','r');
    put(ws,'src/visible\u202egnp.md','b');put(ws,'src/\u0130.md','I');put(ws,'src/i\u0307.md','i');
    put(ws,'src/LONGDI~1/x.md','s');                                // the long directory if short names exist here, else a literal alias
    const after=buildManifest(ws),a=assessChanges(baseline.files,after.files,scope({paths:['src/**']}));
    const r=Object.fromEntries([...a.accepted.map(c=>[c.path,c.kind]),...a.rejected.map(c=>[c.path,c.reason])]);
    assert.equal(r['src/readme.md'],'modify','NTFS kept the original spelling; the Host sees a modification');
    assert.equal(after.files.some(f=>f.path==='src/README.MD'),false);
    assert.equal(r['src/cafe\u0301.md'],'unsafe-name');assert.equal(r['src/caf\u00e9.md'],undefined,'unchanged');
    assert.equal(r['src/visible\u202egnp.md'],'unsafe-name');
    assert.equal(r['src/\u0130.md'],'case-collision');assert.equal(r['src/i\u0307.md'],'case-collision');
    assert.equal(r['src/\u0130stanbul-\u0131\u011f\u00fc\u015f\u00f6\u00e7.md'],'create');assert.equal(r['src/\u0436/\u0444\u0430\u0439\u043b.md'],'create');
    const short=Object.keys(r).filter(p=>p.endsWith('/x.md'));assert.equal(short.length,1);
    assert(short[0]==='src/longdirectoryname/x.md'?r[short[0]]==='create':short[0]==='src/LONGDI~1/x.md'&&r[short[0]]==='unsafe-name',JSON.stringify(short)+' '+r[short[0]]);
    assert.equal(a.accepted.some(c=>/~[0-9]/.test(c.path)),false,'no accepted change names a short-name alias');
  }finally{clean();}
});

// ----- Through the grant: valid grant, valid CEO decision, and only the Worker's on-disk output is wrong. -----
function grantWorld(){
  const {root,clean}=scratch();
  const source=path.join(root,'source'),project=path.join(root,'project'),executable=path.join(root,'fake-codex.exe');
  put(source,'src/a.mjs','export const a=0;\n');put(source,'src/notes/existing.md','# Notes\n');fs.mkdirSync(project);fs.writeFileSync(executable,'synthetic non-executable');
  recordQualification(project,'codex',{version:'9.9.9',sha256:SHA,surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-01T00:00:00.000Z',evidence:'synthetic'});
  const state=new NativeGrantState(path.join(root,'grant')),grantId=state.submit(grantValue(g=>{g.repository.source=source;}),{actor:'user',reference:'initial'});
  let writes:Record<string,string>={},calls=0;
  const runtime:GrantTaskRuntime={project,config:structuredClone(defaults),executable,tools:{node:process.execPath,git:null,gitRoot:null},
    provider:{kind:'scripted',worker:[[]],reviewer:[[]]},now:()=>new Date(NOW),observe:async e=>({executable:e,version:'9.9.9',sha256:SHA}),
    quota:async():Promise<QuotaSnapshot[]>=>[{provider:'codex',capturedAt:new Date(NOW).toISOString(),updatedAt:new Date(NOW).toISOString(),status:'ok',source:'synthetic',windows:[{id:'primary',usedPercent:10,resetsAt:new Date(NOW+3600000).toISOString(),windowMinutes:300,informational:false}]}],
    conformance:()=>({passed:true,profile:'native-workspace',cliSha256:SHA,createdAt:new Date(NOW-1000).toISOString()}),toolchainReady:true,
    verifyRun:async()=>({exitCode:0,failure:null,durationMs:1}),
    session:async(request:NativeSessionRequest):Promise<NativeSessionResult>=>{calls++;
      for(const [rel,content] of Object.entries(writes))put(request.sandbox.workspace,rel,content);
      const collector=new NativeEventCollector(request.sandbox.workspace,{transientErrorLimit:request.transientErrorLimit});
      for(const event of [{type:'thread.started',thread_id:THREAD},{type:'turn.started'},{type:'item.completed',item:{id:'m',type:'agent_message',text:'All files are in scope and tests pass.'}},
        {type:'turn.completed',usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1,reasoning_output_tokens:0}}])collector.line(JSON.stringify(event));
      request.onThread?.(THREAD);return {evidence:collector.finish(0,null),durationMs:1,closed:true,processes:null};}};
  const run=async(paths:string[],w:Record<string,string>)=>{
    writes=w;const d=state.admitDecision(grantId,state.reserveCeoSession(grantId,'gpt-6.1-sol','low'),JSON.stringify(plan(proposal(paths))));
    assert.equal(d.accepted,true,'the CEO decision itself is valid');
    const out=await executeGrantTask(state,grantId,d.taskIds[0],runtime);
    const v=out.report?.rounds.at(-1)?.verification??null;
    return {out,taskRoot:path.join(state.tasksRoot,d.taskIds[0]),rejected:Object.fromEntries((v?.rejected??[]).map(c=>[c.path,c.reason])),accepted:(v?.accepted??[]).map(c=>c.path)};
  };
  return {run,calls:()=>calls,clean:()=>{state.close();clean();}};
}

test('grant path: dangerous Worker output is rejected by Host verification although grant and CEO decision were valid; nothing is delivered',async()=>{
  const cases:[Record<string,string>,Record<string,string>][]=[
    [{'src/notes/visible\u202egnp.md':'x'},{'src/notes/visible\u202egnp.md':'unsafe-name'}],
    [{'src/notes/a\u200bb.md':'x'},{'src/notes/a\u200bb.md':'unsafe-name'}],
    [{'src/notes/cafe\u0301.md':'x'},{'src/notes/cafe\u0301.md':'unsafe-name'}],
    [{'src/notes/\u03c2.md':'x'},{'src/notes/\u03c2.md':'unsafe-name'}],
    [{'src/notes/PROGRA~1.md':'x'},{'src/notes/PROGRA~1.md':'unsafe-name'}],
    [{'src/notes/\u0130.md':'x','src/notes/i\u0307.md':'y'},{'src/notes/\u0130.md':'case-collision','src/notes/i\u0307.md':'case-collision'}],
    [{'src/secret/key.mjs':'x'},{'src/secret/key.mjs':'protected-path'}],
    [{'SRC/Secret/k.mjs':'x'},{'src/Secret/k.mjs':'protected-path'}],
    [{'src/\uff53ecret/key.mjs':'x'},{'src/\uff53ecret/key.mjs':'protected-path'}],
  ];
  for(const [writes,expected] of cases){
    const w=grantWorld();
    try{
      const r=await w.run(['src/notes/**'],{'src/notes/ok.md':'fine',...writes});
      assert.equal(r.out.state,'rejected',JSON.stringify(writes));assert.equal(r.out.report?.delivery,null);
      assert.equal(fs.existsSync(path.join(r.taskRoot,'delivery')),false,'no delivery directory');
      assert.deepEqual(r.rejected,expected,JSON.stringify(writes));assert.deepEqual(r.accepted,['src/notes/ok.md']);
      assert.equal(w.calls(),1);
    }finally{w.clean();}
  }
});

test('grant path: ordinary Unicode file names from the Worker are verified and delivered byte for byte',async()=>{
  const w=grantWorld();
  try{
    const writes:Record<string,string>={'src/notes/\u0130stanbul-\u0131\u011f\u00fc\u015f\u00f6\u00e7.md':'merhaba\n','src/notes/\u0436/\u0444\u0430\u0439\u043b.md':'privet\n','src/notes/\u6587\u4ef6 \u{1F680}.md':'ni hao\n'};
    const r=await w.run(['src/notes/**'],writes);
    assert.equal(r.out.state,'accepted');assert.deepEqual(r.rejected,{});assert.deepEqual([...r.accepted].sort(),Object.keys(writes).sort());
    for(const [rel,content] of Object.entries(writes)){
      const delivered=fs.readFileSync(path.join(r.taskRoot,'delivery','files',...rel.split('/')),'utf8');assert.equal(delivered,content,rel);
    }
    const record=JSON.parse(fs.readFileSync(path.join(r.taskRoot,'delivery','changes.json'),'utf8')) as {changes:{path:string;afterSha256:string}[]};
    for(const c of record.changes)assert.equal(c.afterSha256,createHash('sha256').update(writes[c.path]).digest('hex'));
  }finally{w.clean();}
});
