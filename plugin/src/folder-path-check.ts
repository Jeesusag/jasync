import { collisionKey,validatePath } from "./paths.ts";
import { excludedPath } from "./scan.ts";
import type { FolderOperation } from "./folder-operation";

export type FolderPathEntry={path:string;kind:"file"|"folder"};
/** A complete snapshot of loaded paths; it must include directories and files. */
export interface FolderPathSource{listEntries():Promise<FolderPathEntry[]>;}

/** Verify the local result of an explicitly reviewed operation. This is a
 * read-only check, not authorization to delete, move, merge or create data.
 * The caller must separately reconcile contents, catalog and durable intent. */
export async function verifyResolvedFolderPath(source:FolderPathSource,input:FolderOperation,configDir=".obsidian",requireEmpty=false):Promise<void>{
  const operation={...input};
  if(!operation || operation.version!==4 || operation.type!=="folder" || !["create","move","delete","restore"].includes(operation.action))throw new Error("Invalid folder operation");
  validatePath(operation.path,configDir);if(excludedPath(operation.path,configDir))throw new Error("Excluded folder path");
  const target=collisionKey(operation.path,configDir);
  let from:string|undefined;
  if(operation.action==="move"){
    validatePath(operation.from,configDir);if(excludedPath(operation.from,configDir))throw new Error("Excluded folder path");
    from=collisionKey(operation.from,configDir);
    if(operation.from===operation.path || target.startsWith(from+"/") || from.startsWith(target+"/"))throw new Error("Invalid overlapping folder move");
  }
  const entries=await source.listEntries();if(!Array.isArray(entries) || entries.length>10000)throw new Error("Vault scan limit exceeded");
  const byKey=new Map<string,FolderPathEntry[]>();
  for(const entry of entries){
    if(!entry || typeof entry.path!=="string" || (entry.kind!=="file" && entry.kind!=="folder") || entry.path.length>4096 || entry.path.includes("\0"))throw new Error("Invalid vault path snapshot");
    if(entry.path==="" || entry.path==="/")continue;
    if(entry.path.startsWith("/") || entry.path.includes("\\") || entry.path.split("/").some(part=>!part || part==="." || part===".."))throw new Error("Invalid vault path snapshot");
    const key=entry.path.normalize("NFC").toLowerCase(),items=byKey.get(key)??[];items.push(entry);byKey.set(key,items);
  }
  const within=(key:string,root:string)=>key===root || key.startsWith(root+"/");
  if(operation.action==="delete"){
    if([...byKey.keys()].some(key=>within(key,target)))throw new Error("Folder or descendant requires review");
    return;
  }
  const parts=operation.path.split("/");let parent="";
  for(const part of parts){
    parent=parent?`${parent}/${part}`:part;const matches=byKey.get(collisionKey(parent,configDir))??[];
    if(matches.length!==1 || matches[0].path!==parent || matches[0].kind!=="folder")throw new Error("Folder destination requires review");
  }
  if(requireEmpty && [...byKey.keys()].some(key=>key.startsWith(target+"/")))throw new Error("Folder contents require review");
  if(operation.action==="move" && from!==undefined){
    for(const [key,items] of byKey){
      if(!within(key,from))continue;
      if(from!==target || items.some(item=>item.path!==operation.path && !item.path.startsWith(operation.path+"/")))throw new Error("Folder source requires review");
    }
  }
}
