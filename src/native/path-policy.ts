// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * One path policy for every native boundary: the paths and patterns a grant authorizes, the paths a CEO decision names,
 * and the files a native Worker leaves on disk (Host change classification and delivery). Each boundary calls these
 * functions; none keeps its own copy of the rules.
 *
 * The rules are deterministic and independent of the locale. Ordinary file names of every script stay allowed
 * (Latin/Unicode letters, Cyrillic, CJK, emoji, ASCII space); refused are names that are invisible, reorder their
 * display, have two spellings, alias another entry or device on Windows, or that the Host's two case-insensitive
 * comparisons (foldCase and globMatch's RegExp `i`) would judge differently from NTFS.
 */
import {SafeError,safeRelative} from '../security.ts';

/**
 * Code points that are invisible, reorder the display, separate lines, or have no fixed meaning: C0/C1 controls,
 * format characters (bidi embeddings, overrides and isolates, LRM/RLM/ALM, zero-width space/joiners, BOM, soft hyphen,
 * tag characters), line and paragraph separators, private use, lone surrogates, unassigned code points, every other
 * default-ignorable code point (variation selectors, Hangul fillers...) and every space except U+0020.
 * Unassigned is judged by the pinned Node runtime's Unicode tables.
 */
const UNSAFE_CODE_POINT=/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/u;
const IGNORABLE=/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** Bidi formatting characters, for prose that is otherwise free text. */
export const BIDI_CONTROL=/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const hex=(c:string)=>'U+'+c.codePointAt(0)!.toString(16).toUpperCase().padStart(4,'0');
const ascii=(c:string)=>c.codePointAt(0)!<0x80;
/** Case mapping of one code point the way a non-Unicode RegExp `i` flag (globMatch) canonicalizes it: simple, BMP only, never into ASCII. */
const regexUpper=(c:string)=>{const u=c.toUpperCase();return c.length===1&&u.length===1&&!(ascii(u)&&!ascii(c))?u:c;};
/** The same rule for the lower-case comparisons of this module. */
const simpleLower=(c:string)=>{const l=c.toLowerCase();return [...l].length===1&&!(ascii(l)&&!ascii(c))?l:c;};
/**
 * Case-insensitive comparison key for paths and patterns, one code point at a time. Unlike String#toLowerCase it never
 * changes the length (U+0130 stays itself instead of becoming `i` + U+0307), never maps a non-ASCII character onto
 * ASCII (U+212A KELVIN SIGN is not `k`) and has no context rule (a final capital sigma folds like any other), so it
 * agrees with globMatch and with NTFS on every character the path policy admits.
 */
export const foldCase=(s:string)=>{let out='';for(const c of s)out+=simpleLower(c);return out;};
/**
 * A character is case-stable when its case class is just itself and its one partner under both comparisons the Host
 * makes (foldCase and globMatch's RegExp `i`). Refused because they disagree with each other or with NTFS: final
 * sigma and micro sign (σ/ς, μ/µ match under RegExp `i` but are different NTFS names), titlecase digraphs (ǅ), capital
 * sharp s (ẞ), cased letters outside the BMP. Ordinary letters of every script stay allowed.
 */
function caseStable(c:string):boolean {
  if(ascii(c))return true;
  const lower=simpleLower(c),upper=regexUpper(c);
  return (c===lower||c===upper)&&simpleLower(upper)===lower&&regexUpper(lower)===upper;
}
/**
 * The Unicode part of the policy for every path and path pattern: Unicode Normalization Form C (two spellings of one
 * visible name would otherwise name two different NTFS files), no unsafe code point, no U+FFFD (what Node reports for
 * an on-disk name that is not valid UTF-16, so the manifest would not name the real file), and only case-stable
 * characters. Returns the first problem, or null.
 */
export function pathTextProblem(value:string):string|null {
  if(value.normalize('NFC')!==value)return 'not NFC';
  const bad=UNSAFE_CODE_POINT.exec(value);if(bad)return 'unsafe '+hex(bad[0]);
  if(value.includes('\ufffd'))return 'replacement character U+FFFD';
  for(const c of value)if(!caseStable(c))return 'case-ambiguous '+hex(c);
  return null;
}
/** Free-text policy for argv and absolute paths that are never compared case-insensitively: no unsafe code point, NFC. */
export function textProblem(value:string):string|null {
  if(value.normalize('NFC')!==value)return 'not NFC';
  const bad=UNSAFE_CODE_POINT.exec(value);return bad?'unsafe '+hex(bad[0]):null;
}

/**
 * A segment Windows may resolve to a different entry or to a device: the 8.3 short-name shape (`PROGRA~1`,
 * `ABCDEF~1.TXT`; on a volume with short names it can name another, longer entry) and DOS device names, including the
 * superscript digits Windows also accepts (`COM¹`) and the console/clock devices. Trailing dots and spaces, alternate
 * data streams (`:`), drive and UNC forms are refused earlier by safeRelative.
 */
const SHORT_NAME=/^([^.~]{1,7})~([0-9]{1,7})(?:\.[^.]{1,3})?$/;
const DEVICE=/^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)(?=[ .]|$)/i;
export function windowsAliasProblem(segment:string):string|null {
  const s=SHORT_NAME.exec(segment);
  if(s&&s[1].length+1+s[2].length<=8)return 'short-name alias';
  return DEVICE.test(segment)?'device name':null;
}
/** Repository metadata at any depth: `.git` (and its short name `git~N`), `.gitmodules`, `.gitattributes`, in any case. */
export function repositoryMetadata(path:string):boolean {
  return foldCase(path).split('/').some(s=>s==='.git'||/^git~\d+$/.test(s)||s==='.gitmodules'||s==='.gitattributes');
}
/**
 * The name policy for a concrete relative path (a file a Worker left, a literal pattern): the Unicode rules above and
 * no Windows alias segment. Returns the first problem, or null. Shape (absolute, `..`, separators, reserved
 * characters, trailing dots) is safeRelative's job and is checked before this.
 */
export function pathNameProblem(path:string):string|null {
  const text=pathTextProblem(path);if(text)return text;
  for(const segment of path.split('/')){const alias=windowsAliasProblem(segment);if(alias)return alias;}
  return null;
}
/**
 * Comparison key for names that are, or look, the same entry: per segment compatibility normalization (NFKC: `ﬁ`/`fi`,
 * fullwidth/ASCII, KELVIN SIGN/K), default-ignorable and format characters removed, and every case mapping either Host
 * comparison or NTFS could apply (so σ, ς and Σ share one key). It is deliberately coarser than any file system: two
 * different paths with one key are a collision, never one file. Used only to detect collisions and protected-path
 * look-alikes, never to authorize.
 */
export function aliasKey(path:string):string {
  return path.split('/').map(segment=>{let out='';for(const c of segment.normalize('NFKC').replace(IGNORABLE,''))out+=regexUpper(c).toLowerCase();return out.normalize('NFKC');}).join('/');
}

/**
 * Path patterns: forward slashes, `*`, `**` and `?` only, every literal segment a safe relative name, no repository
 * metadata, the Unicode path policy and no Windows alias segment. Anything else (brackets, braces, negation, `..`,
 * drive or UNC forms, bidi or invisible characters, non-NFC spellings, short names, devices) is refused rather than
 * interpreted.
 */
export function assertPattern(pattern:unknown):asserts pattern is string {
  const refuse=()=>new SafeError('PATTERN_INVALID',t("errors.PATTERN_INVALID"));
  if(typeof pattern!=='string'||!pattern||pattern.length>220||/[\[\]{}!\\:]/.test(pattern)||pattern.startsWith('/')||pathTextProblem(pattern)!==null)throw refuse();
  const probe=pattern.replace(/\*\*/g,'x').replace(/[*?]/g,'x');
  try{safeRelative(probe);}catch{throw refuse();}
  if(pathNameProblem(probe)!==null)throw refuse();
  if(repositoryMetadata(pattern))throw new SafeError('PATTERN_INVALID','Depo meta verisi kapsam olamaz.');
  if(pattern.split('/').some(s=>s.includes('**')&&s!=='**'))throw new SafeError('PATTERN_INVALID',t("errors.PATTERN_INVALID.2"));
}

/** Git metadata can be named as an explicit exclusion, but never as a writable scope. */
export function assertProtectedPattern(pattern:unknown):asserts pattern is string {
  if(pattern!=='.git/**')assertPattern(pattern);
}
