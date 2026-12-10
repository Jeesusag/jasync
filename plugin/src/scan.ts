import { collisionKey,validateNewPortablePath } from "./paths.ts";
import { exceedsUtf8Limit } from "./utf8-limit.ts";
import { checkMarkdownSizeHint,maxMarkdownBytes } from "./markdown-size.ts";
import { LocalScanReviewError } from "./local-scan-review.ts";
import type { CatalogEntry } from "./catalog";
import type { IndexEntry } from "./encrypted-index";

export interface ScanSource { list():Promise<string[]>; readText(path:string):Promise<string>; textSizeHint?(path:string):Promise<number> }
export interface ScanCatalog { list():Promise<CatalogEntry[]> }
export interface ScanIndex { get():Promise<IndexEntry|null> }
export type ScanResult={
  newPaths:string[];
  modified:Array<{fileId:string;path:string}>;
  unchanged:Array<{fileId:string;path:string}>;
  missing:Array<{fileId:string;path:string}>;
  excluded:Array<{fileId:string;path:string}>;
  blocked:Array<{path:string;reason:string;trackedPath?:string}>;
};

/** Never turn exclusions, a partial startup or a scan error into a deletion. */
export function excludedPath(path:string,configDir=".obsidian"):boolean {
  const parts=path.split("/"), config=configDir.toLowerCase();
  return parts.some(part=>{
    const lower=part.toLowerCase();
    return lower===config || lower===".git" || lower===".ds_store" || lower==="thumbs.db" || lower==="desktop.ini" || lower.endsWith(".swp") || lower.endsWith(".tmp") || lower.startsWith("~$");
  });
}

/**
 * Read-only planning. A caller must obtain explicit first-upload confirmation,
 * re-read before encryption, persist operations and reconcile remote changes.
 * Missing files are reported for review, never automatically deleted.
 */
export async function scanMarkdown(source:ScanSource,catalog:ScanCatalog,indexFor:(fileId:string)=>Promise<ScanIndex>,ready:boolean,configDir=".obsidian"):Promise<ScanResult>{
  if(!ready)throw new Error("Vault is not fully loaded");
  const listedEntries=await catalog.list();if(listedEntries.length>10000)throw new Error("Vault scan limit exceeded");
  const allEntries=listedEntries.map(entry=>({...entry})),listedPaths=await source.list();if(listedPaths.length>10000)throw new Error("Vault scan limit exceeded");
  const paths=[...listedPaths],entries=allEntries.filter(entry=>entry.kind!=="folder");
  const folderKeys=new Set(allEntries.filter(entry=>entry.kind==="folder").map(entry=>collisionKey(entry.path,configDir)));
  const result:ScanResult={newPaths:[],modified:[],unchanged:[],missing:[],excluded:[],blocked:[]};
  const catalogPaths=new Map<string,CatalogEntry>();
  for(const entry of allEntries){
    const key=collisionKey(entry.path,configDir),prior=catalogPaths.get(key);
    if(prior && prior.fileId!==entry.fileId){result.blocked.push({path:prior.path,reason:"path-collision"},{path:entry.path,reason:"path-collision"});}
    else catalogPaths.set(key,entry);
  }
  if(result.blocked.length)return result;
  const candidates=new Map<string,string[]>();
  let scanned=0;
  for(const path of paths){
    if(++scanned%512===0)await new Promise<void>(resolve=>setTimeout(resolve,0));
    if(excludedPath(path,configDir) || !path.toLowerCase().endsWith(".md"))continue;
    try{const key=collisionKey(path,configDir);const group=candidates.get(key)??[];group.push(path);candidates.set(key,group);}
    catch{result.blocked.push({path,reason:"invalid-path"});}
  }
  const tracked=new Map(entries.map(entry=>[collisionKey(entry.path,configDir),entry]));
  for(const [key,group] of candidates){
    if(++scanned%512===0)await new Promise<void>(resolve=>setTimeout(resolve,0));
    if(group.length!==1){for(const path of group)result.blocked.push({path,reason:"path-collision"});continue;}
    if(folderKeys.has(key)){result.blocked.push({path:group[0],reason:"path-collision"});continue;}
    const path=group[0],entry=tracked.get(key);
    if(entry && entry.path!==path){result.blocked.push({path,reason:"path-collision",trackedPath:entry.path});continue;}
    if(!entry){
      try{validateNewPortablePath(path,configDir);}catch{result.blocked.push({path,reason:"invalid-path"});continue;}
      try{await checkMarkdownSizeHint(source,path);result.newPaths.push(path);}catch(error){result.blocked.push({path,reason:error instanceof LocalScanReviewError?"too-large":"read-or-index-failure"});}continue;
    }
    try{
      const base=await (await indexFor(entry.fileId)).get();
      if(!base || base.fileId!==entry.fileId || base.path!==path){result.blocked.push({path,reason:"base-unavailable"});continue;}
      if(base.deleted){result.blocked.push({path,reason:"deleted-local-file"});continue;}
      await checkMarkdownSizeHint(source,path);
      const content=await source.readText(path);
      if(exceedsUtf8Limit(content,maxMarkdownBytes)){result.blocked.push({path,reason:"too-large"});continue;}
      (content===base.content?result.unchanged:result.modified).push({fileId:entry.fileId,path});
    }catch(error){result.blocked.push({path,reason:error instanceof LocalScanReviewError?"too-large":"read-or-index-failure"});}
  }
  for(const entry of entries){
    if(++scanned%512===0)await new Promise<void>(resolve=>setTimeout(resolve,0));
    if(excludedPath(entry.path,configDir)){result.excluded.push(entry);continue;}
    if(!entry.path.toLowerCase().endsWith(".md")){result.blocked.push({path:entry.path,reason:"unsupported-type"});continue;}
    if(!candidates.has(collisionKey(entry.path,configDir))){
      try{
        const base=await (await indexFor(entry.fileId)).get();
        if(base && (base.fileId!==entry.fileId || base.path!==entry.path))result.blocked.push({path:entry.path,reason:"base-unavailable"});
        else if(!base?.deleted)result.missing.push(entry);
      }
      catch{result.blocked.push({path:entry.path,reason:"read-or-index-failure"});}
    }
  }
  return result;
}
