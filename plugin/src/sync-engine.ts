import { requireLegacyOperation } from "./queue.ts";
import { OperationJournal } from "./queue.ts";
import { DownloadJournal,Downloader,assertRemoteCutNotBehind,verifyStagedRevision,verifyConfirmedRevision } from "./download.ts";
import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { EncryptedApplyIntent } from "./apply-intent.ts";
import { IndexedMarkdownApplier } from "./indexed-applier.ts";
import { CoordinatedApplier } from "./coordinated-applier.ts";
import { OutgoingIndexer } from "./outgoing-indexer.ts";
import { enqueueLocalMarkdown,enqueueNewMarkdownBatch } from "./local-upload.ts";
import { maxNewNoteBatch } from "./batch-limits.ts";
import { scanMarkdown } from "./scan.ts";
import { filterDeferredScanCollisions } from "./deferred-scan.ts";
import { LocalScanReviewError } from "./local-scan-review.ts";
import { Uploader } from "./upload.ts";
import { SyncCycle } from "./sync-cycle.ts";
import { IndexedAttachmentApplier } from "./indexed-attachment-applier.ts";
import { enqueueAttachment } from "./local-attachment.ts";
import { scanAttachments } from "./scan-attachments.ts";
import { decryptMarkdownRevision } from "./apply-revision.ts";
import { openPathOperation } from "./path-operation.ts";
import { IndexedPathApplier } from "./indexed-path-applier.ts";
import { encodeBase64 } from "./base64.ts";
import { bootstrapSnapshot,checkSnapshotCheckpoint,snapshotPending,verifySnapshotCut } from "./snapshot-bootstrap.ts";
import { SnapshotApplier } from "./snapshot-applier.ts";
import { checkInitialQueuedPaths,checkQueuedTarget } from "./preflight-initial.ts";
import { pendingOperationVersion } from "./pending-operation-version.ts";
import { recoverCancellation } from "./cancellation-recovery.ts";
import { ObservedPathJournal } from "./observed-path-journal.ts";
import { LockedPathGuard } from "./locked-path-guard.ts";
import { claimVaultOperation } from "./vault-operation-lease.ts";
import { recognizeSyntheticProbe } from "./synthetic-probe-recognition.ts";
import type { AtomicStorage } from "./queue";
import type { MarkdownVault } from "./apply-markdown";
import type { LocalSource } from "./local-upload";
import type { Transport } from "./transport";
import type { BinaryVault } from "./indexed-attachment-applier";
import type { AttachmentSource } from "./local-attachment";

export type SyncEngineOptions={
  vaultId:string;deviceId:string;configDir:string;source:LocalSource;vault:MarkdownVault;
  storage:(prefix:string)=>AtomicStorage;transport:Transport;
  deviceKey:(deviceId:string,purpose:"content"|"index"|"intent"|"catalog")=>Promise<CryptoKey>;
  isActive:()=>boolean;approveNew:boolean;
  /** Ephemeral observed events waiting for an earlier operation to be sent. */
  deferredPaths?:Array<{from:string;to?:string;folder?:boolean}>;
  /** Only supply an adapter that guarantees atomic binary compare-and-write. */
  binary?:{source:AttachmentSource;vault:BinaryVault;reviewOnly?:boolean};
};

/** One engine instance owns a vault. It does not infer deletions or moves. */
export async function syncMarkdown(options:SyncEngineOptions):Promise<void>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{await runSyncMarkdown(options);}finally{release();}
}
async function runSyncMarkdown(options:SyncEngineOptions):Promise<void>{
  const {vaultId,deviceId,configDir,source,transport}=options;
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  const storage=(prefix:string):AtomicStorage=>{
    const raw=options.storage(prefix);
    return {read:async()=>{check();const value=await raw.read();check();return value;},replace:async value=>{check();await raw.replace(value);check();}};
  };
  const suffix=deviceId.replace(/-/g,"");
  check();
  if((await new LockedPathGuard(storage(`locked-${suffix}`)).snapshot()).dirty)throw new Error("Cambios de ruta requieren revisión");
  const [contentKey,indexKey,intentKey,catalogKey]=await Promise.all((["content","index","intent","catalog"] as const).map(p=>options.deviceKey(deviceId,p)));
  check();
  const observed=await new ObservedPathJournal(storage(`observed-${suffix}`),intentKey,vaultId,deviceId).snapshot();
  if(observed.overflowed)throw new Error("Observed path overflow requires manual recovery");
  // Until durable events have been reconciled, never infer uploads or missing
  // paths from their sources or destinations, even after a process restart.
  const observedPaths=observed.events.map(({event})=>"from" in event?{from:event.from,to:event.to,folder:event.type==="folder-move"}:{from:event.path,folder:event.type==="folder-delete"});
  const deferredPaths=[...(options.deferredPaths??[]),...observedPaths];
  const journal=await OperationJournal.load(storage(`out-${suffix}`));
  // A previous recovery intent must finish its server handshake before any
  // upload or download can mutate state. The encrypted operation remains in
  // the journal until a future reconciliation step has preserved its contents.
  if(await recoverCancellation(journal,transport,check))throw new Error("Cancellation confirmed; local reconciliation requires review");
  const downloadStorage=storage(`in-${suffix}`),downloadWasAbsent=await downloadStorage.read()===null;
  const downloads=await DownloadJournal.load(downloadStorage),snapshotStorage=storage(`snap-${suffix}`);
  const catalog=new EncryptedCatalog(storage(`cat-${suffix}`),catalogKey,vaultId,deviceId,configDir);
  const indexFor=async(id:string)=>new EncryptedIndex(storage(`idx-${suffix}-${id.replace(/-/g,"")}`),indexKey,vaultId,id,configDir);
  const intentFor=async(id:string)=>new EncryptedApplyIntent(storage(`int-${suffix}-${id.replace(/-/g,"")}`),intentKey,vaultId,id,configDir);
  const safeVault:MarkdownVault={
    allPaths:()=>{check();return options.vault.allPaths();},
    createText:async(path,text)=>{check();await options.vault.createText(path,text);},
    processText:async(path,fn)=>{check();await options.vault.processText(path,current=>{check();return fn(current);});}
  };
  const inner=new IndexedMarkdownApplier(safeVault,vaultId,async id=>{check();return options.deviceKey(id,"content");},indexFor,intentFor,configDir,catalog);
  const committer=new OutgoingIndexer(vaultId,deviceId,contentKey,indexFor,catalog,configDir);
  const binary=options.binary;
  const safeBinary:BinaryVault|null=binary?{
    allPaths:()=>{check();return binary.vault.allPaths();},
    createBinary:async(path,bytes)=>{check();await binary.vault.createBinary(path,bytes);},
    processBinary:async(path,fn)=>{check();await binary.vault.processBinary(path,bytes=>{check();return fn(bytes);});}
  }:null;
  const attachment=safeBinary?new IndexedAttachmentApplier(safeBinary,vaultId,async id=>{check();return options.deviceKey(id,"content");},indexFor,intentFor,catalog,configDir):null;
  const pathApplier=new IndexedPathApplier({
    listPaths:async()=>{check();return options.vault.allPaths();},
    readContent:async(path,format)=>{
      check();if(format==="markdown")return source.readText(path);
      if(!binary)throw new Error("Binary adapter unavailable");
      return encodeBase64(await binary.source.readBinary(path));
    }
  },vaultId,async id=>{check();return options.deviceKey(id,"content");},indexFor,catalog,configDir);
  const routing={apply:async(revision:import("./transport").RemoteRevision)=>{
    if(revision.kind==="delete"){await pathApplier.apply(revision);return;}
    check();let writerKey:CryptoKey;
    try{writerKey=await options.deviceKey(revision.device_id,"content");}catch(error){check();throw error;}
    check();
    let markdown=true;
    try{await decryptMarkdownRevision(writerKey,vaultId,revision);check();}catch{check();markdown=false;}
    if(markdown){await inner.apply(revision);return;}
    let pathOperation=true;
    try{await openPathOperation(writerKey,vaultId,revision,configDir);check();}catch{check();pathOperation=false;}
    if(pathOperation){await pathApplier.apply(revision);return;}
    if(!attachment)throw new Error("Unsupported encrypted revision");
    await attachment.apply(revision);
  }};
  const downloader=new Downloader(downloads,transport,new CoordinatedApplier(routing,journal,committer,deviceId));
  const uploader=new Uploader(journal,{submit:async op=>{
    requireLegacyOperation(op);
    const version=op.baseRevision==="0"?null:await pendingOperationVersion(contentKey,vaultId,op);check();
    if(typeof transport.snapshot!=="function" || typeof transport.submitConditional!=="function")throw new Error("Conditional inventory is unavailable");
    let cut:string|null;
    if(op.baseRevision==="0")cut=await checkInitialQueuedPaths(vaultId,configDir,[op],catalog,transport,id=>options.deviceKey(id,"content"),check);
    else if(version===3){
      const revision={cursor:(BigInt(op.baseRevision)+1n).toString(),file_id:op.fileId,operation_id:op.operationId,device_id:deviceId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext};
      const change=await openPathOperation(contentKey,vaultId,revision,configDir);check();
      cut=change.type==="delete"?(typeof transport.vaultCursor==="function"?await transport.vaultCursor():(await transport.snapshot()).cut):await checkQueuedTarget(vaultId,configDir,{id:op.fileId,path:change.path},catalog,transport,id=>options.deviceKey(id,"content"),check);
    }else cut=typeof transport.vaultCursor==="function"?await transport.vaultCursor():(await transport.snapshot()).cut;
    check();
    if(cut===null)throw new Error("Initial inventory cut unavailable");
    assertRemoteCutNotBehind(downloads,cut);
    await verifySnapshotCut(await snapshotStorage.read(),transport,false);check();
    await verifyConfirmedRevision(downloads,transport);check();
    await verifyStagedRevision(downloads,transport);check();
    return transport.submitConditional(op,cut);
  }},committer);
  const snapshotRaw=await snapshotStorage.read();checkSnapshotCheckpoint(snapshotRaw,downloads.snapshot().cursor,downloadWasAbsent,downloads.confirmedAnchor());
  let snapshotInProgress=snapshotPending(snapshotRaw);
  const initialSnapshot=new SnapshotApplier(safeVault,safeBinary,vaultId,async id=>{check();return options.deviceKey(id,"content");},async cursor=>{check();const result=await transport.revision(cursor);check();return result;},indexFor,intentFor,catalog,configDir,(revision,material)=>recognizeSyntheticProbe({vaultId,deviceId,configDir,indexKey,catalogKey,storage,check},revision,material));
  const cycle=new SyncCycle({
    download:async()=>{
      if(snapshotInProgress && typeof transport.snapshot!=="function")throw new Error("Initial snapshot must be recovered before incremental synchronization");
      if(typeof transport.snapshot==="function" && (snapshotInProgress || (downloadWasAbsent && downloads.snapshot().cursor==="0" && !downloads.snapshot().inflight && !(await journal.pending()).length && !(await catalog.list()).length))){
        try{await bootstrapSnapshot(snapshotStorage,downloads,journal,transport,initialSnapshot);snapshotInProgress=false;}
        catch(error){snapshotInProgress=snapshotPending(await snapshotStorage.read());throw error;}
      }
      await verifySnapshotCut(await snapshotStorage.read(),transport,false);check();
      let count:number;do{check();count=await downloader.drain(1000);}while(count===1000);
    },
    upload:async()=>{
      // On a transient network failure SyncCycle still stages local changes,
      // but an incompatible server must never receive or apply revisions.
      await transport.requireSyncCapabilities();check();
      const pending=await journal.pending();
      for(const op of pending)requireLegacyOperation(op);
      if(snapshotInProgress && pending.length)throw new Error("Snapshot must be recovered before upload");
      if(pending.some(op=>op.baseRevision==="0")){
        if(typeof transport.snapshot!=="function")throw new Error("Initial inventory is unavailable");
        await committer.prepareAll(pending,check);
        await checkInitialQueuedPaths(vaultId,configDir,pending,catalog,transport,id=>options.deviceKey(id,"content"),check);
      }
      let remaining:number;do{check();remaining=(await uploader.flush(1000)).remaining;}while(remaining>0);
    },
    queueLocal:async()=>{
      // A transient outage during bootstrap leaves the cut and staged item
      // durable. Keep the filesystem untouched and propagate the original
      // retryable network error instead of scanning a partial catalog.
      if(snapshotInProgress)return;
      check();const pending=await journal.pending();for(const op of pending)requireLegacyOperation(op);
      await committer.prepareAll(pending,check);
      const pendingIds=new Set(pending.map(item=>item.fileId)),catalogEntries=await catalog.list();
      const pendingPaths=new Set(catalogEntries.filter(item=>pendingIds.has(item.fileId)).map(item=>item.path));
      const stagedPaths=new Set(pendingPaths);
      const pendingDestinations=new Set<string>();
      const deferredSources=new Set<string>();
      const deferredMoves:Array<{from:string;to:string}>=[];
      for(const event of deferredPaths){
        const sources=event.folder?catalogEntries.filter(entry=>entry.path.startsWith(event.from+"/")).map(entry=>entry.path):[event.from];
        for(const from of sources){deferredSources.add(from);pendingPaths.add(from);if(event.to){const to=event.folder?event.to+from.slice(event.from.length):event.to;pendingDestinations.add(to);pendingPaths.add(to);deferredMoves.push({from,to});}}
      }
      for(const operation of pending){
        check();
        requireLegacyOperation(operation);
        const revision={cursor:(BigInt(operation.baseRevision)+1n).toString(),file_id:operation.fileId,operation_id:operation.operationId,device_id:deviceId,base_revision:operation.baseRevision,kind:operation.kind,protocol_version:operation.protocolVersion,nonce:operation.nonce,ciphertext:operation.ciphertext};
        try{const change=await openPathOperation(contentKey,vaultId,revision,configDir);if(change.type==="move"){pendingDestinations.add(change.path);pendingPaths.add(change.path);stagedPaths.add(change.path);}}
        catch{check();/* Non-path operations have already been validated by prepare. */}
      }
      const scanCatalog=binary?{list:async()=> (await catalog.list()).filter(item=>item.path.toLowerCase().endsWith(".md"))}:catalog;
      const plan=await scanMarkdown(source,scanCatalog,indexFor,true,configDir);check();
      const blocked=filterDeferredScanCollisions(plan.blocked,deferredMoves).filter(item=>!(item.reason==="base-unavailable" && stagedPaths.has(item.path)));
      const missing=plan.missing.filter(item=>!pendingIds.has(item.fileId) && !deferredSources.has(item.path)),newPaths=plan.newPaths.filter(path=>!pendingDestinations.has(path));
      if(blocked.length || missing.length || plan.excluded.length)throw new LocalScanReviewError("files",[...blocked,...missing.map(item=>({path:item.path,reason:"missing"})),...plan.excluded.map(item=>({path:item.path,reason:"excluded"}))]);
      if(newPaths.length && !options.approveNew)throw new Error("New notes require approval");
      const binaryPending=new Set([...pendingPaths].filter(path=>!path.toLowerCase().endsWith(".md")));
      const binaryPlan=binary?await scanAttachments(binary.source,catalog,indexFor,configDir,binaryPending,deferredMoves):null;check();
      if(binaryPlan?.missing.length)throw new LocalScanReviewError("attachments",binaryPlan.missing.map(path=>({path,reason:"missing"})));
      if(binaryPlan?.newPaths.length && !options.approveNew)throw new Error("New attachments require approval");
      for(let i=0;i<newPaths.length;i+=maxNewNoteBatch){check();await enqueueNewMarkdownBatch(source,catalog,indexFor,journal,contentKey,vaultId,newPaths.slice(i,i+maxNewNoteBatch),options.approveNew,configDir,undefined,options.isActive);}
      for(const path of plan.modified.filter(item=>!pendingIds.has(item.fileId)).map(item=>item.path)){
        check();await enqueueLocalMarkdown(source,catalog,indexFor,journal,contentKey,vaultId,path,options.approveNew,configDir);
      }
      if(binary && binaryPlan){
        for(const path of [...binaryPlan.newPaths,...binaryPlan.modified]){check();await enqueueAttachment(binary.source,catalog,indexFor,journal,contentKey,vaultId,path,options.approveNew,configDir);}
      }
    }
  });
  await cycle.run();check();
}
