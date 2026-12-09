import { parseFlatJson } from "./flat-json.ts";
import type { AtomicStorage } from "./queue";

/** Advisory local clock value only; never used to advance a sync cursor. */
export async function readSyncTime(storage:AtomicStorage,vaultId:string,deviceId:string):Promise<number|null>{
  const raw=await storage.read();if(raw===null)return null;
  if(raw.length>512)throw new Error("Invalid sync time");
  const value=parseFlatJson(raw) as Record<string,unknown>;
  if(Object.keys(value).sort().join(",")!=="deviceId,time,vaultId,version" || value.version!==1 || value.vaultId!==vaultId || value.deviceId!==deviceId || typeof value.time!=="number" || !Number.isSafeInteger(value.time) || value.time<0 || value.time>8640000000000000)throw new Error("Invalid sync time");
  return value.time;
}

/** Avoid writing on every polling cycle; a failed write is not retried here. */
export async function recordSyncTime(storage:AtomicStorage,vaultId:string,deviceId:string,time:number):Promise<void>{
  if(!Number.isSafeInteger(time) || time<0 || time>8640000000000000)throw new Error("Invalid sync time");
  const previous=await readSyncTime(storage,vaultId,deviceId);
  if(previous!==null && time>=previous && time-previous<60000)return;
  await storage.replace(JSON.stringify({version:1,vaultId,deviceId,time}));
}
