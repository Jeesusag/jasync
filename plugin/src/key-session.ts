import { createRecovery,recoverMasterKey } from "./recovery.ts";
import type { RecoveryEnvelope } from "./recovery.ts";
import { importVaultRoot,deriveDeviceKey } from "./key-derivation.ts";

export interface RecoveryTransport {
  storeRecovery(envelope:RecoveryEnvelope):Promise<void>;
  recovery():Promise<RecoveryEnvelope>;
}
type Pending={code:string;masterKey:Uint8Array<ArrayBuffer>;envelope:RecoveryEnvelope};

/** Keys live only in memory; this experimental session never persists the code. */
export class KeySession {
  private pending:Pending|null=null;
  private unlocked:CryptoKey|null=null;
  private vaultId:string|null=null;
  private busy=false;
  private mayBePublished=false;
  private generation=0;
  private readonly derived=new Map<string,Promise<CryptoKey>>();

  get isUnlocked():boolean{return this.unlocked!==null;}
  /** Bind long-running work to this exact unlocked session, including its vault. */
  activeFor(vaultId:string):()=>boolean{
    const root=this.unlocked,generation=this.generation;
    return ()=>root!==null && this.unlocked===root && this.vaultId===vaultId && this.generation===generation;
  }
  get pendingCode():string|null{return this.pending?.code??null;}
  get isBusy():boolean{return this.busy;}
  get pendingMayBePublished():boolean{return this.pending!==null && this.mayBePublished;}
  async deviceKey(deviceId:string,purpose:"content"|"index"|"intent"|"catalog"):Promise<CryptoKey>{
    const root=this.unlocked,vault=this.vaultId,generation=this.generation;
    if(!root || !vault)throw new Error("Key session is locked");
    const cacheId=JSON.stringify([deviceId,purpose]);
    let pending=this.derived.get(cacheId);
    if(pending){this.derived.delete(cacheId);this.derived.set(cacheId,pending);}
    else{
      pending=deriveDeviceKey(root,vault,deviceId,purpose);this.derived.set(cacheId,pending);
      if(this.derived.size>64)this.derived.delete(this.derived.keys().next().value!);
    }
    try{const key=await pending;this.ensureCurrent(generation);return key;}
    catch(error){if(this.derived.get(cacheId)===pending)this.derived.delete(cacheId);throw error;}
  }

  private async exclusive<T>(action:(generation:number)=>Promise<T>):Promise<T>{
    if(this.busy)throw new Error("Key operation already running");
    this.busy=true;const generation=this.generation;
    try{return await action(generation);}finally{this.busy=false;}
  }
  private ensureCurrent(generation:number):void{if(generation!==this.generation)throw new Error("Key session closed");}

  async prepare(vaultId:string,progress?:(percent:number)=>void):Promise<string>{
    return this.exclusive(async generation=>{
      if(this.pending || this.unlocked)throw new Error("Key session already initialized");
      const pending=await createRecovery(vaultId,progress?percent=>{if(generation===this.generation)progress(percent);}:undefined);
      if(generation!==this.generation){pending.masterKey.fill(0);throw new Error("Key session closed");}
      this.pending=pending;return pending.code;
    });
  }

  async publish(confirmation:string,transport:RecoveryTransport):Promise<void>{
    return this.exclusive(async generation=>{
      const pending=this.pending;
      if(!pending || confirmation!==pending.code)throw new Error("Recovery code confirmation does not match");
      // Keep the code and original key until the server reads back the exact
      // envelope; a lost response or false acknowledgement must be retryable.
      const expected={...pending.envelope};
      this.mayBePublished=true;
      await transport.storeRecovery({...expected});this.ensureCurrent(generation);
      const stored=await transport.recovery();this.ensureCurrent(generation);
      if(!stored || Object.keys(stored).sort().join(",")!=="ciphertext,kdf,nonce,salt,vaultId,version" ||
        stored.version!==expected.version || stored.vaultId!==expected.vaultId || stored.kdf!==expected.kdf ||
        stored.salt!==expected.salt || stored.nonce!==expected.nonce || stored.ciphertext!==expected.ciphertext)throw new Error("Recovery envelope readback differs");
      const key=await importVaultRoot(pending.masterKey);
      this.ensureCurrent(generation);
      pending.masterKey.fill(0);this.pending=null;this.mayBePublished=false;this.unlocked=key;this.vaultId=pending.envelope.vaultId;
    });
  }

  async unlock(code:string,vaultId:string,transport:RecoveryTransport,progress?:(percent:number)=>void):Promise<void>{
    return this.exclusive(async generation=>{
      // Replacing an active root without locking would let in-flight operations
      // derive keys from different sessions under the same generation.
      if(this.unlocked)throw new Error("Key session already unlocked");
      if(this.pending)throw new Error("Finish or cancel pending recovery setup");
      const envelope=await transport.recovery();this.ensureCurrent(generation);
      const raw=await recoverMasterKey(code,envelope,vaultId,progress?percent=>{if(generation===this.generation)progress(percent);}:undefined);
      try {
        this.ensureCurrent(generation);
        const key=await importVaultRoot(raw);
        this.ensureCurrent(generation);this.unlocked=key;this.vaultId=vaultId;
      } finally {raw.fill(0);}
    });
  }

  lock():void {
    this.generation++;
    this.derived.clear();
    if(this.pending)this.pending.masterKey.fill(0);
    this.pending=null;this.mayBePublished=false;this.unlocked=null;this.vaultId=null;
  }
}
