import { decodeBase64,encodeBase64 } from "./base64.ts";
import { parseFlatJson } from "./flat-json.ts";
import { parseUniqueJson } from "./unique-json.ts";
import type { AtomicStorage } from "./queue";
import type { ObservedPathEvent } from "./observed-path-buffer";

type Entry={id:string;event:ObservedPathEvent};
type State={version:1;overflowed:boolean;events:Entry[]};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const encoder=new TextEncoder(),maxBytes=25*1024*1024,maxEvents=1000;
function validPath(value:unknown):value is string{return typeof value==="string" && value.length>0 && value.length<=4096 && !value.includes("\0");}
function validEvent(value:unknown):value is ObservedPathEvent{
  if(!value || typeof value!=="object" || Array.isArray(value))return false;
  const event=value as Record<string,unknown>,keys=Object.keys(event).sort().join(",");
  const deferred=event.deferred===undefined || typeof event.deferred==="boolean";
  if(!deferred)return false;
  if(event.type==="move" || event.type==="folder-move")return (keys==="from,to,type" || keys==="deferred,from,to,type") && validPath(event.from) && validPath(event.to);
  if(event.type==="delete" || event.type==="folder-delete")return (keys==="path,type" || keys==="deferred,path,type") && validPath(event.path);
  return false;
}
function validate(value:unknown):asserts value is State{
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid observed path journal");
  const state=value as Record<string,unknown>;
  if(Object.keys(state).sort().join(",")!=="events,overflowed,version" || state.version!==1 || typeof state.overflowed!=="boolean" || !Array.isArray(state.events) || state.events.length>maxEvents)throw new Error("Invalid observed path journal");
  const ids=new Set<string>();
  for(const item of state.events){
    if(!item || typeof item!=="object" || Array.isArray(item) || Object.keys(item).sort().join(",")!=="event,id" || typeof item.id!=="string" || !uuid.test(item.id) || ids.has(item.id) || !validEvent(item.event))throw new Error("Invalid observed path journal");
    ids.add(item.id);
  }
}

/** Encrypted event log. A single runtime owns a device's store. The backing
 * adapter cannot promise fsync; a failed replacement requires reopening. */
export class ObservedPathJournal{
  private chain:Promise<void>=Promise.resolve();private poisoned=false;private readonly aad:Uint8Array<ArrayBuffer>;
  private readonly storage:AtomicStorage;private readonly key:CryptoKey;
  constructor(storage:AtomicStorage,key:CryptoKey,vaultId:string,deviceId:string){
    if(!uuid.test(vaultId)||!uuid.test(deviceId)||key.type!=="secret"||key.algorithm.name!=="AES-GCM"||(key.algorithm as AesKeyAlgorithm).length!==256)throw new Error("Invalid observed path journal configuration");
    this.storage=storage;this.key=key;
    this.aad=encoder.encode(JSON.stringify(["jasync-observed-paths",1,vaultId,deviceId]));
  }
  private run<T>(task:()=>Promise<T>):Promise<T>{const result=this.chain.then(()=>{if(this.poisoned)throw new Error("Observed path journal must be reopened");return task();});this.chain=result.then(()=>undefined,()=>undefined);return result;}
  private async read():Promise<State>{
    const raw=await this.storage.read();if(raw===null)return {version:1,overflowed:false,events:[]};
    let envelope:unknown;try{envelope=parseFlatJson(raw);}catch{throw new Error("Invalid observed path envelope");}
    if(!envelope || typeof envelope!=="object" || Array.isArray(envelope))throw new Error("Invalid observed path envelope");
    const e=envelope as Record<string,unknown>;
    if(Object.keys(e).sort().join(",")!=="ciphertext,nonce,version" || e.version!==1 || typeof e.nonce!=="string" || typeof e.ciphertext!=="string")throw new Error("Invalid observed path envelope");
    let nonce:Uint8Array<ArrayBuffer>,cipher:Uint8Array<ArrayBuffer>;
    try{nonce=decodeBase64(e.nonce,12);cipher=decodeBase64(e.ciphertext,maxBytes+16);}catch{throw new Error("Invalid observed path envelope");}
    if(nonce.length!==12 || cipher.length<16)throw new Error("Invalid observed path envelope");
    const plain=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:nonce,additionalData:this.aad,tagLength:128},this.key,cipher));
    try{const value:unknown=parseUniqueJson(new TextDecoder("utf-8",{fatal:true}).decode(plain));validate(value);return value;}finally{plain.fill(0);}
  }
  private async write(value:State,beforeCommit:()=>void=()=>{}):Promise<void>{
    validate(value);const plain=encoder.encode(JSON.stringify(value));
    try{
      if(plain.length>maxBytes)throw new Error("Observed path journal size limit reached");
      const nonce=crypto.getRandomValues(new Uint8Array(12));
      const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:this.aad,tagLength:128},this.key,plain);
      beforeCommit();
      try{await this.storage.replace(JSON.stringify({version:1,nonce:encodeBase64(nonce),ciphertext:encodeBase64(new Uint8Array(cipher))}));}catch(error){this.poisoned=true;throw error;}
    }finally{plain.fill(0);}
  }
  private async writeReviewed(previous:State,next:State,check:()=>void):Promise<void>{
    await this.write(next,check);
    // A path event or session change may arrive while replacement is pending.
    // Retain the old head for replay before releasing this instance's queue.
    try{check();}catch(error){await this.write(previous);throw error;}
  }
  snapshot():Promise<State>{return this.run(async()=>{const state=await this.read();return {version:1,overflowed:state.overflowed,events:state.events.map(item=>({id:item.id,event:{...item.event}}))};});}
  append(event:ObservedPathEvent):Promise<boolean>{const captured={...event};return this.run(async()=>{
    if(!validEvent(captured))throw new Error("Invalid observed path event");
    const state=await this.read();
    if(state.overflowed)return false;
    if(state.events.length>=maxEvents){await this.write({...state,overflowed:true});return false;}
    const id=crypto.randomUUID();if(state.events.some(item=>item.id===id))throw new Error("Observed path event ID collision");
    await this.write({...state,events:[...state.events,{id,event:captured}]});return true;
  });}
  /** Remove only the exact head after its operation is durably registered or
   * the caller has verified that it is untracked. */
  removeHead(id:string,beforeCommit:()=>void=()=>{}):Promise<void>{return this.run(async()=>{
    const state=await this.read();if(state.events[0]?.id!==id)throw new Error("Observed path head changed");
    await this.writeReviewed(state,{...state,events:state.events.slice(1)},beforeCommit);
  });}
  markDeferred(id:string,beforeCommit:()=>void=()=>{}):Promise<void>{return this.run(async()=>{
    const state=await this.read();if(state.events[0]?.id!==id)throw new Error("Observed path head changed");
    if(state.events[0].event.deferred){beforeCommit();return;}
    await this.writeReviewed(state,{...state,events:[{...state.events[0],event:{...state.events[0].event,deferred:true}},...state.events.slice(1)]},beforeCommit);
  });}
}
