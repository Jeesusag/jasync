import type { AtomicStorage } from "./queue";
import { parseFlatJson } from "./flat-json.ts";

type State={version:1;generation:number;dirty:boolean};
function parse(raw:string|null):State{
  if(raw===null)return {version:1,generation:0,dirty:false};
  const value:unknown=parseFlatJson(raw);
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid locked path guard");
  const state=value as Record<string,unknown>;
  if(Object.keys(state).sort().join(",")!=="dirty,generation,version" || state.version!==1 || typeof state.dirty!=="boolean" || !Number.isSafeInteger(state.generation) || (state.generation as number)<1)throw new Error("Invalid locked path guard");
  return state as State;
}

/** Contains no paths or content. One runtime serializes changes for a device. */
export class LockedPathGuard{
  private chain:Promise<void>=Promise.resolve();private poisoned=false;
  constructor(storage:AtomicStorage){this.storage=storage;}
  private readonly storage:AtomicStorage;
  private run<T>(fn:()=>Promise<T>):Promise<T>{const task=this.chain.then(()=>{if(this.poisoned)throw new Error("Locked path guard must be reopened");return fn();});this.chain=task.then(()=>undefined,()=>undefined);return task;}
  private async write(state:State):Promise<void>{try{await this.storage.replace(JSON.stringify(state));}catch(error){this.poisoned=true;throw error;}}
  snapshot():Promise<State>{return this.run(async()=>({...parse(await this.storage.read())}));}
  observe():Promise<void>{return this.run(async()=>{
    const state=parse(await this.storage.read());if(state.generation===Number.MAX_SAFE_INTEGER)throw new Error("Locked path guard exhausted");
    await this.write({version:1,generation:state.generation+1,dirty:true});
  });}
  /** Only after a user has reviewed and reconciled the affected vault. */
  acknowledge(generation:number,check:()=>void=()=>{}):Promise<void>{return this.run(async()=>{
    check();const state=parse(await this.storage.read());check();
    if(!state.dirty || state.generation!==generation)throw new Error("Locked path changes changed during review");
    await this.write({...state,dirty:false});
    // If the review became stale during the asynchronous replacement, restore
    // the warning before releasing this instance's serialization queue.
    try{check();}catch(error){await this.write(state);throw error;}
  });}
}
