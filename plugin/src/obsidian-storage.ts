import type { DataAdapter } from "obsidian";
import type { AtomicStorage } from "./queue";
import { sha256 } from "@noble/hashes/sha2.js";
import { parseFlatJson } from "./flat-json.ts";

type RecordFile = {version: 1; sequence: number; payload: string; checksum: string};
const adapterLocks=new WeakMap<object,Map<string,Promise<void>>>();

async function withJournalLock<T>(adapter:object,path:string,action:()=>Promise<T>):Promise<T>{
  let locks=adapterLocks.get(adapter);if(!locks){locks=new Map();adapterLocks.set(adapter,locks);}
  const previous=locks.get(path)??Promise.resolve();
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  const tail=previous.then(()=>held);locks.set(path,tail);
  await previous;
  try{return await action();}finally{release();if(locks.get(path)===tail)locks.delete(path);}
}

async function checksum(sequence: number, payload: string): Promise<string> {
  // Hash precisely the original JSON representation without allocating a
  // second UTF-8 buffer for the entire potentially large encrypted journal.
  const hash=sha256.create(),encoder=new TextEncoder(),chunkSize=65536;
  hash.update(encoder.encode(`["jasync-journal",1,${sequence},"`));
  let nextYield=1048576;
  for(let start=0;start<payload.length;){
    let end=Math.min(start+chunkSize,payload.length);
    // JSON.stringify must see surrogate pairs together, including at chunk edges.
    if(end<payload.length && /[\uD800-\uDBFF]/.test(payload[end-1]) && /[\uDC00-\uDFFF]/.test(payload[end]))end--;
    hash.update(encoder.encode(JSON.stringify(payload.slice(start,end)).slice(1,-1)));start=end;
    // Large journals are hashed on the UI thread; let input and lifecycle
    // callbacks run rather than monopolizing it for an entire record.
    if(start<payload.length && start>=nextYield){nextYield=start+1048576;await new Promise<void>(resolve=>setTimeout(resolve,0));}
  }
  hash.update(encoder.encode('"]'));
  const digest=hash.digest();
  return Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Two independently checked slots reduce the risk of a torn write. A damaged
 * slot blocks recovery rather than silently accepting possibly older state.
 * DataAdapter exposes no fsync or atomicity guarantee, so this does not claim
 * durability through power loss or protection against undetected rollback.
 * One storage instance belongs to one journal owner. The in-memory lock only
 * coordinates instances using the same adapter object in this module instance;
 * external processes and other adapter objects still need vault-wide exclusion.
 */
export class ObsidianJournalStorage implements AtomicStorage {
  private readonly paths: [string, string];
  private readonly adapter: Pick<DataAdapter, "exists" | "read" | "write">;
  private observed:string|null|undefined;
  private poisoned=false;

  constructor(adapter: Pick<DataAdapter, "exists" | "read" | "write">, pluginDir: string, prefix = "journal") {
    if (!pluginDir || pluginDir.startsWith("/") || pluginDir.includes("\\") || pluginDir.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid plugin directory");
    if (!/^[a-z][a-z0-9-]{0,80}$/.test(prefix)) throw new Error("Invalid journal prefix");
    this.adapter = adapter;
    this.paths = [`${pluginDir}/${prefix}-a.json`, `${pluginDir}/${prefix}-b.json`];
  }

  private async slots(): Promise<Array<{index: number; record: RecordFile}>> {
    const records: Array<{index: number; record: RecordFile}> = [];
    for (let index = 0; index < this.paths.length; index++) {
      const path = this.paths[index];
      if (!await this.adapter.exists(path)) continue;
      const text = await this.adapter.read(path);
      let value: unknown;
      try { value = parseFlatJson(text); } catch { throw new Error("Journal slot is damaged; manual recovery required"); }
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Journal slot is damaged; manual recovery required");
      const record = value as RecordFile;
      if (Object.keys(record).sort().join(",") !== "checksum,payload,sequence,version" || record.version !== 1 || !Number.isSafeInteger(record.sequence) || record.sequence < 1 || typeof record.payload !== "string" || typeof record.checksum !== "string" || record.checksum !== await checksum(record.sequence, record.payload)) throw new Error("Journal slot is damaged; manual recovery required");
      records.push({index, record});
    }
    if (records.length === 2 && (records[0].record.sequence === records[1].record.sequence || Math.abs(records[0].record.sequence - records[1].record.sequence) !== 1)) throw new Error("Inconsistent journal slots; manual recovery required");
    if (records.length === 1 && records[0].record.sequence > 1) throw new Error("Journal slot is missing; manual recovery required");
    return records.sort((a, b) => b.record.sequence - a.record.sequence);
  }

  async read(): Promise<string | null> {
    return withJournalLock(this.adapter,this.paths[0],async()=>{
      if(this.poisoned)throw new Error("Journal storage must be reopened after a write failure");
      const records=await this.slots();
      this.observed=records.length?`${records[0].record.sequence}:${records[0].record.checksum}`:null;
      return records.length?records[0].record.payload:null;
    });
  }

  private async write(index:number,sequence:number,payload:string):Promise<string>{
    if (!Number.isSafeInteger(sequence)) throw new Error("Journal sequence exhausted");
    const record: RecordFile = {version: 1, sequence, payload, checksum: await checksum(sequence, payload)};
    const text = JSON.stringify(record);
    await this.adapter.write(this.paths[index], text);
    if (await this.adapter.read(this.paths[index]) !== text) throw new Error("Journal write verification failed");
    return record.checksum;
  }

  private async verifyPair(expected:Array<{index:number;sequence:number;checksum:string;payload:string}>):Promise<void>{
    for(const item of expected){
      if(!await this.adapter.exists(this.paths[item.index]))throw new Error("Journal slots changed during writing; reload required");
      let value:unknown;try{value=parseFlatJson(await this.adapter.read(this.paths[item.index]));}catch{throw new Error("Journal slots changed during writing; reload required");}
      if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Journal slots changed during writing; reload required");
      const record=value as RecordFile;
      if(Object.keys(record).sort().join(",")!=="checksum,payload,sequence,version" || record.version!==1 || record.sequence!==item.sequence || record.checksum!==item.checksum || record.payload!==item.payload)throw new Error("Journal slots changed during writing; reload required");
    }
  }

  async replace(payload: string): Promise<void> {
    return withJournalLock(this.adapter,this.paths[0],async()=>{
      if(this.poisoned)throw new Error("Journal storage must be reopened after a write failure");
      if(this.observed===undefined)throw new Error("Journal must be read before writing");
      let records = await this.slots();
      const current=records.length?`${records[0].record.sequence}:${records[0].record.checksum}`:null;
      if(current!==this.observed)throw new Error("Journal changed since it was read; reload required");
      try{
        if(records.length===0){
          // Both initial slots contain the same payload; losing the second one
          // cannot silently roll a committed operation back to an empty journal.
          const first=await this.write(0,1,payload),digest=await this.write(1,2,payload);
          await this.verifyPair([{index:0,sequence:1,checksum:first,payload},{index:1,sequence:2,checksum:digest,payload}]);
          this.observed=`2:${digest}`;return;
        }
        if(records.length===1){
          // Upgrade an older one-slot journal before recording a new state.
          const previous=records[0],index=1-previous.index,digest=await this.write(index,2,previous.record.payload);
          await this.verifyPair([{index,sequence:2,checksum:digest,payload:previous.record.payload},{index:previous.index,sequence:previous.record.sequence,checksum:previous.record.checksum,payload:previous.record.payload}]);
          records=await this.slots();
        }
        const previous=records[0],index=1-previous.index,sequence=previous.record.sequence+1,digest=await this.write(index,sequence,payload);
        await this.verifyPair([{index,sequence,checksum:digest,payload},{index:previous.index,sequence:previous.record.sequence,checksum:previous.record.checksum,payload:previous.record.payload}]);
        this.observed=`${sequence}:${digest}`;
      }catch(error){this.poisoned=true;throw error;}
    });
  }
}
