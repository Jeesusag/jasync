import { collisionKey,validateNewPortablePath } from "./paths.ts";
import { excludedPath } from "./scan.ts";
import { checkAttachmentSizeHint,readAttachmentForSync,type AttachmentSource } from "./local-attachment.ts";
import type { EncryptedCatalog } from "./catalog";
import type { EncryptedIndex } from "./encrypted-index";
import { equalsBase64 } from "./base64.ts";
import { LocalScanReviewError } from "./local-scan-review.ts";

/** Missing attachments are reported, never interpreted as deletions. */
export async function scanAttachments(source:AttachmentSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,configDir=".obsidian",pendingPaths:ReadonlySet<string>=new Set(),deferredMoves:readonly {from:string;to:string}[]=[]):Promise<{newPaths:string[];modified:string[];missing:string[]}> {
  const pendingSnapshot=new Set(pendingPaths),listedPaths=await source.list();if(listedPaths.length>10000)throw new Error("Vault scan limit exceeded");
  const paths=[...listedPaths],listedEntries=await catalog.list();if(listedEntries.length>10000)throw new Error("Vault scan limit exceeded");
  const allEntries=listedEntries.map(entry=>({...entry})),entries=allEntries.filter(e=>e.kind!=="folder" && !e.path.toLowerCase().endsWith(".md") && !pendingSnapshot.has(e.path));
  const catalogPaths=new Map<string,{fileId:string;path:string}>();
  for(const entry of allEntries){
    const key=collisionKey(entry.path,configDir),prior=catalogPaths.get(key);
    if(prior && prior.fileId!==entry.fileId)throw new LocalScanReviewError("attachments",[{path:prior.path,reason:"path-collision"},{path:entry.path,reason:"path-collision"}]);
    catalogPaths.set(key,entry);
  }
  const folderKeys=new Set(allEntries.filter(entry=>entry.kind==="folder").map(entry=>collisionKey(entry.path,configDir)));
  const pendingKeys=new Map<string,string>(),pendingGroups=new Map<string,string[]>();
  for(const path of pendingSnapshot){
    const key=collisionKey(path,configDir),group=pendingGroups.get(key)??[];group.push(path);pendingGroups.set(key,group);
  }
  for(const [key,group] of pendingGroups){
    if(group.length===1){
      const tracked=catalogPaths.get(key);
      if(tracked && !folderKeys.has(key) && tracked.path!==group[0])throw new LocalScanReviewError("attachments",[{path:tracked.path,reason:"path-collision"},{path:group[0],reason:"path-collision"}]);
      pendingKeys.set(key,group[0]);continue;
    }
    const tracked=catalogPaths.get(key),related=deferredMoves.filter(move=>group.includes(move.from) || group.includes(move.to));
    const first=related[0],valid=group.length===2 && tracked && first && tracked.path===first.from && group.includes(first.from) && group.includes(first.to) && related.every(move=>move.from===first.from && move.to===first.to);
    if(!valid)throw new LocalScanReviewError("attachments",group.map(path=>({path,reason:"path-collision"})));
    pendingKeys.set(key,first.to);
  }
  const groups=new Map<string,string[]>();
  let scanned=0;
  for(const path of paths){
    if(++scanned%512===0)await new Promise<void>(resolve=>setTimeout(resolve,0));
    if(excludedPath(path,configDir) || path.toLowerCase().endsWith(".md"))continue;
    let key:string;
    try{key=collisionKey(path,configDir);}catch{throw new LocalScanReviewError("attachments",[{path,reason:"invalid-path"}]);}
    if(folderKeys.has(key))throw new LocalScanReviewError("attachments",[{path,reason:"path-collision"}]);
    const group=groups.get(key)??[];group.push(path);groups.set(key,group);
  }
  const tracked=new Map(entries.map(entry=>[collisionKey(entry.path,configDir),entry])),newPaths:string[]=[],modified:string[]=[],missing:string[]=[];
  for(const [key,group] of groups){
    if(++scanned%512===0)await new Promise<void>(resolve=>setTimeout(resolve,0));
    if(group.length!==1)throw new LocalScanReviewError("attachments",group.map(path=>({path,reason:"path-collision"})));
    const pending=pendingKeys.get(key);
    if(pending!==undefined){if(group[0]!==pending)throw new LocalScanReviewError("attachments",[{path:pending,reason:"path-collision"},{path:group[0],reason:"path-collision"}]);continue;}
    const path=group[0],entry=tracked.get(key);if(entry && entry.path!==path)throw new LocalScanReviewError("attachments",[{path:entry.path,reason:"path-collision"},{path,reason:"path-collision"}]);
    if(!entry){
      try{validateNewPortablePath(path,configDir);}catch{throw new LocalScanReviewError("attachments",[{path,reason:"invalid-path"}]);}
      await checkAttachmentSizeHint(source,path);
      newPaths.push(path);continue;
    }
    const base=await (await indexFor(entry.fileId)).get();if(!base || base.fileId!==entry.fileId || base.path!==path)throw new LocalScanReviewError("attachments",[{path,reason:"base-unavailable"}]);
    if(base.deleted)throw new LocalScanReviewError("attachments",[{path,reason:"deleted-local-file"}]);
    await checkAttachmentSizeHint(source,path);
    const bytes=await readAttachmentForSync(source,path);
    if(!equalsBase64(bytes,base.content))modified.push(path);
  }
  for(const entry of entries){
    if(++scanned%512===0)await new Promise<void>(resolve=>setTimeout(resolve,0));
    if(!groups.has(collisionKey(entry.path,configDir))){
      const base=await (await indexFor(entry.fileId)).get();
      if(base && (base.fileId!==entry.fileId || base.path!==entry.path))throw new LocalScanReviewError("attachments",[{path:entry.path,reason:"base-unavailable"}]);
      if(!base?.deleted)missing.push(entry.path);
    }
  }
  return {newPaths,modified,missing};
}
