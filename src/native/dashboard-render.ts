// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import type {SupportedLocale} from '../i18n/index.ts';
import {RUN_ID} from './apply.ts';
import {decodeProgressEvent,isProgressEvent,renderProgressEvent} from './progress.ts';
import type {ProgressEvent,ProgressEventKind} from './progress.ts';

/** Escapes HTML special characters so untrusted repository/model/report strings can never inject markup. */
export function escapeHtml(input:string):string {
  return input
    .replaceAll('&','&amp;')
    .replaceAll('<','&lt;')
    .replaceAll('>','&gt;')
    .replaceAll('"','&quot;')
    .replaceAll("'",'&#39;');
}

/** Renders a unified diff (`delivery.patch`) as safely escaped, line-colored HTML. */
export function renderUnifiedDiffHtml(patchText:string):string {
  const normalized=patchText.replace(/\r\n/g,'\n');
  const lines=normalized.split('\n');
  if(lines.length&&lines[lines.length-1]==='')lines.pop();
  const rendered=lines.map((line,idx)=>{
    let cls='diff-ctx';
    if(line.startsWith('diff ')||line.startsWith('index ')||line.startsWith('--- ')||line.startsWith('+++ ')){
      cls='diff-file';
    }else if(line.startsWith('@@')){
      cls='diff-hunk';
    }else if(line.startsWith('+')){
      cls='diff-add';
    }else if(line.startsWith('-')){
      cls='diff-del';
    }
    return `<div class="diff-line ${cls}"><span class="diff-ln">${idx+1}</span><span class="diff-code">${escapeHtml(line)}</span></div>`;
  });
  return `<div class="diff-view">${rendered.join('\n')}</div>`;
}

function renderInlineMarkdown(raw:string):string {
  // Split by inline code spans first so text inside `...` is escaped verbatim without bold/italic expansion.
  const parts=raw.split(/(`[^`\n]+`)/g);
  return parts.map(part=>{
    if(part.startsWith('`')&&part.endsWith('`')&&part.length>=2){
      return `<code>${escapeHtml(part.slice(1,-1))}</code>`;
    }
    let safe=escapeHtml(part);
    safe=safe.replace(/\*\*([^*\n]+)\*\*/g,'<strong>$1</strong>');
    safe=safe.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:]|$)/g,'$1<em>$2</em>');
    return safe;
  }).join('');
}

/** Renders overnight `summary.md` markdown to safely escaped semantic HTML. Never passes raw HTML through. */
export function renderMarkdownHtml(markdown:string):string {
  const lines=markdown.replace(/\r\n/g,'\n').split('\n');
  const out:string[]=[];
  let inList=false;
  const closeList=()=>{if(inList){out.push('</ul>');inList=false;}};

  for(const rawLine of lines){
    const line=rawLine.trimEnd();
    const trimmed=line.trim();
    if(!trimmed){
      closeList();
      continue;
    }
    if(trimmed.startsWith('### ')){
      closeList();
      out.push(`<h3>${renderInlineMarkdown(trimmed.slice(4))}</h3>`);
      continue;
    }
    if(trimmed.startsWith('## ')){
      closeList();
      out.push(`<h2>${renderInlineMarkdown(trimmed.slice(3))}</h2>`);
      continue;
    }
    if(trimmed.startsWith('# ')){
      closeList();
      out.push(`<h1>${renderInlineMarkdown(trimmed.slice(2))}</h1>`);
      continue;
    }
    const listMatch=/^(\s*)[-*]\s+(.*)$/.exec(line);
    if(listMatch){
      if(!inList){out.push('<ul>');inList=true;}
      const nested=listMatch[1].length>=2?' class="md-sub"':'';
      out.push(`<li${nested}>${renderInlineMarkdown(listMatch[2])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${renderInlineMarkdown(trimmed)}</p>`);
  }
  closeList();
  return out.join('\n');
}

/** Extracts unique valid run IDs referenced by `npm start -- apply <runId>` lines in overnight summaries. */
export function extractApplyRunIds(markdown:string):string[] {
  const seen=new Set<string>();
  const out:string[]=[];
  const re=/npm start -- apply ([A-Za-z0-9._-]+)/g;
  let m:RegExpExecArray|null;
  while((m=re.exec(markdown))!==null){
    const runId=m[1];
    if(RUN_ID.test(runId)&&!seen.has(runId)){
      seen.add(runId);
      out.push(runId);
    }
  }
  return out;
}

/** Formats a single Server-Sent Events frame, sanitizing event/id against newline injection. */
export function formatSseEvent(event:string,data:unknown,id?:string|number):string {
  const cleanEvent=String(event).replace(/[\r\n]/g,'').trim()||'message';
  const payload=typeof data==='string'?data:JSON.stringify(data);
  const lines:string[]=[];
  if(id!==undefined&&id!==null){
    const cleanId=String(id).replace(/[\r\n]/g,'');
    if(cleanId)lines.push(`id: ${cleanId}`);
  }
  lines.push(`event: ${cleanEvent}`);
  for(const dataLine of payload.replace(/\r\n/g,'\n').split('\n')){
    lines.push(`data: ${dataLine}`);
  }
  return lines.join('\n')+'\n\n';
}

export interface ParsedProgressMeta {
  kind?:ProgressEventKind;
  phase:string;
  role?:'ceo'|'worker'|'reviewer'|'host';
  provider?:string;
  model?:string|null;
  effort?:string|null;
  taskKey?:string|null;
  providerSwitch?:{role:string;from:string;to:string;code:string};
}

/** Builds dashboard progress metadata directly from a structured ProgressEvent (no regex parsing). */
export function progressMetaFromEvent(event:ProgressEvent,locale?:SupportedLocale):ParsedProgressMeta {
  const phase=renderProgressEvent(event,locale);
  switch(event.kind){
    case 'ceo-plan':
    case 'ceo-decide':
      return {
        kind:event.kind,
        phase,
        role:'ceo',
        provider:event.provider??undefined,
        model:event.model??null,
        effort:event.effort??null,
      };
    case 'worker':
      return {
        kind:event.kind,
        phase,
        role:'worker',
        provider:event.provider??undefined,
        model:event.model??null,
        effort:event.effort??null,
        taskKey:event.task??null,
      };
    case 'reviewer':
      return {
        kind:event.kind,
        phase,
        role:'reviewer',
        provider:event.provider??undefined,
        model:event.model??null,
        effort:event.effort??null,
      };
    case 'host-verify':
    case 'deps':
      return {
        kind:event.kind,
        phase,
        role:'host',
        provider:'host',
        model:null,
        effort:null,
      };
    case 'provider-switch':
      return {
        kind:event.kind,
        phase,
        providerSwitch:{
          role:event.role??'',
          from:event.from??'',
          to:event.to??'',
          code:event.reason??'',
        },
      };
  }
}

/**
 * Extracts dashboard progress metadata.
 * - Preferred path: structured `ProgressEvent` (object or encoded `__NATIVE_PROGRESS_EVENT__` line).
 * - Legacy fallback: regex parser retained solely for old Turkish run logs.
 */
export function parseProgressMeta(input:string|ProgressEvent,locale?:SupportedLocale):ParsedProgressMeta {
  if(isProgressEvent(input)){
    return progressMetaFromEvent(input,locale);
  }
  const decoded=decodeProgressEvent(input);
  if(decoded){
    return progressMetaFromEvent(decoded.event,locale);
  }
  // Legacy fallback parser for old Turkish run logs only:
  const stripped=input.replace(/^\[\d{2}:\d{2}\]\s*/,'').trim();
  const swMatch=/^Sağlayıcı geçişi \(([^)]+)\):\s*(\S+)\s*(?:→|->)\s*(\S+)\s*\(([^)]+)\)/.exec(stripped);
  if(swMatch){
    return {
      phase:stripped,
      providerSwitch:{role:swMatch[1],from:swMatch[2],to:swMatch[3],code:swMatch[4]},
    };
  }
  const ceoMatch=/^CEO (?:planlıyor|karar veriyor)\s*\(([^)]+)\)/.exec(stripped);
  if(ceoMatch){
    const [provider,model=null,effort=null]=ceoMatch[1].split('/').map(s=>s.trim());
    return {phase:stripped,role:'ceo',provider,model,effort};
  }
  const workerMatch=/^Worker çalışıyor\s*\(([^,)]+)(?:,\s*görev\s+([^)]+))?\)/.exec(stripped);
  if(workerMatch){
    const [provider,model=null,effort=null]=workerMatch[1].split('/').map(s=>s.trim());
    return {phase:stripped,role:'worker',provider,model,effort,taskKey:workerMatch[2]?.trim()??null};
  }
  const revMatch=/^Reviewer inceliyor\s*\(([^)]+)\)/.exec(stripped);
  if(revMatch){
    const [provider,model=null,effort=null]=revMatch[1].split('/').map(s=>s.trim());
    return {phase:stripped,role:'reviewer',provider,model,effort};
  }
  if(/^(Bağımlılıklar|Başlangıç doğrulaması|Host doğrulaması)/.test(stripped)){
    return {phase:stripped,role:'host',provider:'host',model:null,effort:null};
  }
  return {phase:stripped};
}
