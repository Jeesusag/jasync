import { DownloadJournal,Downloader,assertRemoteCutNotBehind,verifyStagedRevision,verifyConfirmedRevision } from "./download.ts";
import { OperationJournal } from "./queue.ts";
import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { EncryptedFolderIndex } from "./encrypted-folder-index.ts";
import { EncryptedApplyIntent } from "./apply-intent.ts";
import { IndexedMarkdownApplier } from "./indexed-applier.ts";
import { IndexedAttachmentApplier } from "./indexed-attachment-applier.ts";
import { IndexedPathApplier } from "./indexed-path-applier.ts";
import { FolderRevisionApplier,previewFolderRevision } from "./folder-revision-applier.ts";
import { FolderSnapshotApplier } from "./folder-snapshot-applier.ts";
import { inspectFolderSnapshot } from "./folder-snapshot-history.ts";
import { assertObservedPathsDisjoint,assertPendingPathsDisjoint } from "./folder-pending-paths.ts";
import { FolderOutgoingCommitter } from "./folder-outgoing-committer.ts";
import { MixedOutgoingCommitter } from "./mixed-outgoing-committer.ts";
import { OutgoingIndexer } from "./outgoing-indexer.ts";
import { CoordinatedApplier } from "./coordinated-applier.ts";
import { SnapshotApplier } from "./snapshot-applier.ts";
import { bootstrapSnapshotV2,checkSnapshotCheckpointV2,snapshotPendingV2,verifySnapshotCut } from "./snapshot-bootstrap.ts";
import { checkInitialQueuedPathsV2,checkQueuedTargetV2 } from "./preflight-initial.ts";
import { enqueueLocalMarkdown,enqueueNewMarkdownBatch } from "./local-upload.ts";
import { maxNewNoteBatch } from "./batch-limits.ts";
import { enqueueAttachment } from "./local-attachment.ts";
import { enqueueReviewedFolderOperation } from "./local-folder-operation.ts";
import { verifyResolvedFolderPath } from "./folder-path-check.ts";
import { collisionKey } from "./paths.ts";
import { excludedPath,scanMarkdown } from "./scan.ts";
import { filterDeferredScanCollisions } from "./deferred-scan.ts";
import { LocalScanReviewError } from "./local-scan-review.ts";
import { scanAttachments } from "./scan-attachments.ts";
import { decryptMarkdownRevision } from "./apply-revision.ts";
import { openPathOperation } from "./path-operation.ts";
import { openCompatibleFolderOperation } from "./folder-operation.ts";
import { encodeBase64 } from "./base64.ts";
import { recoverCancellation } from "./cancellation-recovery.ts";
import { ObservedPathJournal } from "./observed-path-journal.ts";
import { LockedPathGuard } from "./locked-path-guard.ts";
import { claimVaultOperation } from "./vault-operation-lease.ts";
import { recognizeSyntheticProbe } from "./synthetic-probe-recognition.ts";
import { SyncCycle } from "./sync-cycle.ts";
import { retryableSyncError } from "./retry.ts";
import { findCommittedLegacy } from "./legacy-committed.ts";
import { Uploader } from "./upload.ts";
import type { AtomicStorage,PendingOperation } from "./queue";
import type { CompatibleRevision,TransportV2 } from "./transport-v2";
import type { FolderPathSource } from "./folder-path-check";
import type { CompatibleFolderRevision } from "./folder-operation";
import type { SyncEngineOptions } from "./sync-engine";
import type { MarkdownVault } from "./apply-markdown";
import type { BinaryVault } from "./indexed-attachment-applier";

export type SyncV2Options=Omit<SyncEngineOptions,"transport"> & {transport:TransportV2;folderSource:FolderPathSource;queueEmptyFolders?:boolean};
export class FolderReviewRequired extends Error{
  constructor(){super("Folder revision requires explicit review");this.name="FolderReviewRequired";}
}

/** Experimental: the caller must serialize all vault work and negotiate v2 first. */
export async function syncV2(options:SyncV2Options):Promise<void>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{await runSyncV2(options);}finally{release();}
}
async function runSyncV2(options:SyncV2Options):Promise<void>{
  const {vaultId,deviceId,configDir,source,transport}=options,check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();let preflightError:unknown=null;
  try{await transport.requireSyncCapabilities();}catch(error){if(!retryableSyncError(error))throw error;preflightError=error;}check();
  const storage=(prefix:string):AtomicStorage=>{
    const raw=options.storage(prefix);
    return {read:async()=>{check();const value=await raw.read();check();return value;},replace:async value=>{check();await raw.replace(value);check();}};
  };
  const suffix=deviceId.replace(/-/g,""),locked=new LockedPathGuard(storage(`locked-${suffix}`));
  if((await locked.snapshot()).dirty)throw new Error("Cambios de ruta requieren revisión");
  const [contentKey,indexKey,intentKey,catalogKey]=await Promise.all((["content","index","intent","catalog"] as const).map(p=>options.deviceKey(deviceId,p)));check();
  const pathJournal=new ObservedPathJournal(storage(`observed-${suffix}`),intentKey,vaultId,deviceId),observed=await pathJournal.snapshot();
  if(observed.overflowed)throw new Error("Observed path overflow requires manual recovery");
  const observedPaths=observed.events.map(({event})=>"from" in event?{from:event.from,to:event.to,folder:event.type==="folder-move"}:{from:event.path,folder:event.type==="folder-delete"});
  const deferredPaths=[...(options.deferredPaths??[]),...observedPaths];
  const journal=await OperationJournal.load(storage(`out-${suffix}`));
  if(await recoverCancellation(journal,transport,check))throw new Error("Cancellation confirmed; local reconciliation requires review");
  const incoming=storage(`in-${suffix}`),wasAbsent=await incoming.read()===null;
  if(preflightError && wasAbsent)throw preflightError;
  const downloads=preflightError?await DownloadJournal.loadExistingV2(incoming):await DownloadJournal.loadV2(incoming),snapshotStorage=storage(`snap-${suffix}`);
  const catalog=new EncryptedCatalog(storage(`cat-${suffix}`),catalogKey,vaultId,deviceId,configDir,true);
  const indexFor=async(id:string)=>new EncryptedIndex(storage(`idx-${suffix}-${id.replace(/-/g,"")}`),indexKey,vaultId,id,configDir);
  const folderIndexFor=async(id:string)=>new EncryptedFolderIndex(storage(`fidx-${suffix}-${id.replace(/-/g,"")}`),indexKey,vaultId,id,configDir);
  const intentFor=async(id:string)=>new EncryptedApplyIntent(storage(`int-${suffix}-${id.replace(/-/g,"")}`),intentKey,vaultId,id,configDir);
  const safeVault:MarkdownVault={allPaths:()=>{check();return options.vault.allPaths();},createText:async(path,text)=>{check();await options.vault.createText(path,text);},processText:async(path,fn)=>{check();await options.vault.processText(path,current=>{check();return fn(current);});}};
  const binary=options.binary,safeBinary:BinaryVault|null=binary?{allPaths:()=>{check();return binary.vault.allPaths();},createBinary:async(path,bytes)=>{check();await binary.vault.createBinary(path,bytes);},processBinary:async(path,fn)=>{check();await binary.vault.processBinary(path,bytes=>{check();return fn(bytes);});}}:null;
  const keyFor=async(id:string)=>{check();const key=await options.deviceKey(id,"content");check();return key;};
  const note=new IndexedMarkdownApplier(safeVault,vaultId,keyFor,indexFor,intentFor,configDir,catalog);
  const attachment=safeBinary?new IndexedAttachmentApplier(safeBinary,vaultId,keyFor,indexFor,intentFor,catalog,configDir):null;
  const paths=new IndexedPathApplier({listPaths:async()=>{check();return options.vault.allPaths();},readContent:async(path,format)=>{check();if(format==="markdown")return source.readText(path);if(!binary)throw new Error("Binary adapter unavailable");return encodeBase64(await binary.source.readBinary(path));}},vaultId,keyFor,indexFor,catalog,configDir);
  const folderOptions={vaultId,deviceId,source:options.folderSource,catalog,indexFor:folderIndexFor,journal,contentKey,isActive:options.isActive,configDir};
  const folders=new FolderOutgoingCommitter(folderOptions),files=new OutgoingIndexer(vaultId,deviceId,contentKey,indexFor,catalog,configDir),committer=new MixedOutgoingCommitter(contentKey,vaultId,files,folders,deviceId);
  const folderApplier=new FolderRevisionApplier(vaultId,options.folderSource,catalog,folderIndexFor,keyFor,options.isActive,configDir);
  const folderGuard={vaultId,deviceId,contentKey,keyFor,isActive:options.isActive,configDir};
  const checkFolderPaths=async(revision:CompatibleFolderRevision)=>{
    const current=await pathJournal.snapshot(),fence=await locked.snapshot();check();
    if(current.overflowed || fence.dirty)throw new Error("Observed path changes require reconciliation before folder review");
    if(current.events.length)await assertObservedPathsDisjoint(folderGuard,revision,current.events.map(item=>item.event));
    const cancellation=await journal.cancellation(),pending=await journal.pending();check();
    if(cancellation)throw new Error("Cancellation recovery required");
    if(pending.some(op=>op.fileId===revision.file_id))throw new Error("Local operation conflicts with folder revision");
    if(pending.length)await assertPendingPathsDisjoint(folderGuard,revision,pending);check();
  };
  const replayFolder=async(revision:CompatibleFolderRevision)=>{
    const preview=await previewFolderRevision(await keyFor(revision.device_id),vaultId,revision,configDir),index=await (await folderIndexFor(revision.file_id)).get();
    if(!index || index.revision!==revision.cursor || index.proof!==preview.proof)throw new FolderReviewRequired();
    await checkFolderPaths(revision);await folderApplier.applyReviewed(revision,preview.proof);await checkFolderPaths(revision);
  };
  const route={apply:async(revision:CompatibleRevision)=>{
    if(revision.protocol_version===2){
      if(revision.payload_format===4){
        await replayFolder(revision as import("./folder-operation").FolderRevisionV2);return;
      }
      if(revision.payload_format===1){await note.apply(revision);return;}
      if(revision.payload_format===2){if(!attachment)throw new Error("Attachment synchronization is disabled");await attachment.apply(revision);return;}
      if(revision.payload_format===3){await paths.apply(revision);return;}
      throw new Error("Unsupported encrypted revision");
    }
    const writerKey=await keyFor(revision.device_id);
    if(revision.kind==="delete"){
      let isFolder=true;try{await previewFolderRevision(writerKey,vaultId,revision,configDir);}catch{check();isFolder=false;}
      if(isFolder)await replayFolder(revision);else await paths.apply(revision);return;
    }
    let isNote=true;try{await decryptMarkdownRevision(writerKey,vaultId,revision);}catch{check();isNote=false;}
    if(isNote){await note.apply(revision);return;}
    let isPath=true;try{await openPathOperation(writerKey,vaultId,revision,configDir);}catch{check();isPath=false;}
    if(isPath){await paths.apply(revision);return;}
    let isFolder=true;try{await previewFolderRevision(writerKey,vaultId,revision,configDir);}catch{check();isFolder=false;}
    if(isFolder){await replayFolder(revision);return;}
    if(!attachment)throw new Error("Unsupported encrypted revision");await attachment.apply(revision);
  }};
  const conditionalSubmitter={submit:async(op:PendingOperation)=>{
    if(op.protocolVersion!==2){
      const cut=typeof transport.vaultCursor==="function"?await transport.vaultCursor():(await transport.snapshot()).cut;check();
      assertRemoteCutNotBehind(downloads,cut);
      await verifySnapshotCut(await snapshotStorage.read(),transport,true);check();
      await verifyConfirmedRevision(downloads,transport);check();await verifyStagedRevision(downloads,transport);check();
      return findCommittedLegacy(op,deviceId,transport,check);
    }
    let cut:string|null=null;
    if(op.baseRevision==="0")cut=await checkInitialQueuedPathsV2(vaultId,configDir,[op],catalog,transport,keyFor,check);
    else if(op.payloadFormat===3){const change=await openPathOperation(contentKey,vaultId,pendingRevision(op),configDir);check();cut=change.type==="delete"?(typeof transport.vaultCursor==="function"?await transport.vaultCursor():(await transport.snapshot()).cut):await checkQueuedTargetV2(vaultId,configDir,{id:op.fileId,path:change.path,folder:false},catalog,transport,keyFor,check);}
    else if(op.payloadFormat===4){const change=await openCompatibleFolderOperation(contentKey,vaultId,pendingRevision(op) as CompatibleFolderRevision,configDir);check();cut=change.action==="delete"?(typeof transport.vaultCursor==="function"?await transport.vaultCursor():(await transport.snapshot()).cut):await checkQueuedTargetV2(vaultId,configDir,{id:op.fileId,path:change.path,folder:true},catalog,transport,keyFor,check);}
    else cut=typeof transport.vaultCursor==="function"?await transport.vaultCursor():(await transport.snapshot()).cut;
    check();
    if(cut===null)throw new Error("Initial inventory cut unavailable");
    assertRemoteCutNotBehind(downloads,cut);
    await verifySnapshotCut(await snapshotStorage.read(),transport,true);check();
    await verifyConfirmedRevision(downloads,transport);check();
    await verifyStagedRevision(downloads,transport);check();
    return transport.submitConditional(op,cut);
  }};
  const downloader=new Downloader(downloads,transport,new CoordinatedApplier(route,journal,committer,deviceId)),uploader=new Uploader(journal,conditionalSubmitter,committer);
  const snapshotRaw=await snapshotStorage.read();checkSnapshotCheckpointV2(snapshotRaw,downloads.snapshot().cursor,wasAbsent,downloads.confirmedAnchor());
  let snapshotInProgress=snapshotPendingV2(snapshotRaw);
  if(snapshotRaw!==null && !snapshotInProgress && downloads.requiresInitialInventory())await downloads.completeInitialInventory();
  const snapshotFiles=new SnapshotApplier(safeVault,safeBinary,vaultId,keyFor,async cursor=>{check();const result=await transport.revision(cursor);check();return result;},indexFor,intentFor,catalog,configDir,(revision,material)=>recognizeSyntheticProbe({vaultId,deviceId,configDir,indexKey,catalogKey,storage,check},revision,material));
  const snapshotFolder=new FolderSnapshotApplier({vaultId,source:options.folderSource,catalog,indexFor:folderIndexFor,keyFor,readRevision:cursor=>transport.revision(cursor),isActive:options.isActive,configDir});
  const snapshotRoute={apply:async(revision:CompatibleRevision)=>{
    let folder:CompatibleFolderRevision|null=null;
    if(revision.protocol_version===2 && revision.payload_format===4)folder=revision as import("./folder-operation").FolderRevisionV2;
    else if(revision.protocol_version===1){try{await previewFolderRevision(await keyFor(revision.device_id),vaultId,revision,configDir);folder=revision;}catch{check();}}
    if(folder){
      const material=await inspectFolderSnapshot(vaultId,folder,keyFor,cursor=>transport.revision(cursor),options.isActive,configDir),index=await (await folderIndexFor(revision.file_id)).get();
      if(!index || index.revision!==revision.cursor || index.proof!==material.proof)throw new FolderReviewRequired();
      await checkFolderPaths(folder);await snapshotFolder.applyReviewed(folder,material.proof);await checkFolderPaths(folder);return;
    }
    await snapshotFiles.apply(revision);
  }};
  const pendingRevision=(op:PendingOperation):CompatibleRevision=>{
    const common={cursor:(BigInt(op.baseRevision)+1n).toString(),file_id:op.fileId,operation_id:op.operationId,device_id:deviceId,base_revision:op.baseRevision,kind:op.kind,nonce:op.nonce,ciphertext:op.ciphertext};
    return op.protocolVersion===2?{...common,protocol_version:2,payload_format:op.payloadFormat}:{...common,protocol_version:1};
  };
  await new SyncCycle({
    download:async()=>{
      if(snapshotInProgress || (downloads.requiresInitialInventory() && downloads.snapshot().cursor==="0" && !downloads.snapshot().inflight && !(await journal.pending()).length && !(await catalog.list()).length)){
        try{await bootstrapSnapshotV2(snapshotStorage,downloads,journal,transport,snapshotRoute);snapshotInProgress=false;}
        catch(error){snapshotInProgress=snapshotPendingV2(await snapshotStorage.read());throw error;}
      }
      await verifySnapshotCut(await snapshotStorage.read(),transport,true);check();
      let count:number;do{check();count=await downloader.drain(1000);}while(count===1000);
      if(downloads.requiresInitialInventory() && !(await journal.pending()).length)await downloads.completeInitialInventory();
    },
    upload:async()=>{
      await transport.requireSyncCapabilities();check();const pending=await journal.pending();
      if(snapshotInProgress && pending.length)throw new Error("Snapshot must be recovered before upload");
      if(downloads.requiresInitialInventory() && pending.length){
        const state=downloads.snapshot();
        if(state.inflight || pending.some(op=>BigInt(op.baseRevision)>BigInt(state.cursor)))throw new Error("Initial download checkpoint requires reconciliation");
      }
      if(pending.some(op=>op.baseRevision==="0")){for(const op of pending)await committer.prepare(op);await checkInitialQueuedPathsV2(vaultId,configDir,pending,catalog,transport,keyFor,check);}
      if(downloads.requiresInitialInventory() && pending.length)await downloads.completeInitialInventory();
      let remaining:number;do{check();remaining=(await uploader.flush(1000)).remaining;}while(remaining>0);
    },
    queueLocal:async()=>{
      if(snapshotInProgress)return;
      check();const pending=await journal.pending();for(const op of pending){check();await committer.prepare(op);}
      const pendingIds=new Set(pending.map(item=>item.fileId)),entries=await catalog.list(),pendingPaths=new Set(entries.filter(item=>pendingIds.has(item.fileId)).map(item=>item.path)),stagedPaths=new Set(pendingPaths),destinations=new Set<string>(),deferredSources=new Set<string>();
      const deferredMoves:Array<{from:string;to:string}>=[];
      for(const event of deferredPaths){const sources=event.folder?entries.filter(entry=>entry.kind!=="folder" && entry.path.startsWith(event.from+"/")).map(entry=>entry.path):[event.from];for(const from of sources){deferredSources.add(from);pendingPaths.add(from);if(event.to){const to=event.folder?event.to+from.slice(event.from.length):event.to;destinations.add(to);pendingPaths.add(to);deferredMoves.push({from,to});}}}
      for(const op of pending){check();try{const change=await openPathOperation(contentKey,vaultId,pendingRevision(op),configDir);if(change.type==="move"){destinations.add(change.path);pendingPaths.add(change.path);stagedPaths.add(change.path);}}catch{check();/* prepare authenticated each queued operation */}}
      const noteCatalog={list:async()=>(await catalog.list()).filter(entry=>entry.kind==="folder" || !binary || entry.path.toLowerCase().endsWith(".md"))};
      const plan=await scanMarkdown(source,noteCatalog,indexFor,true,configDir);check();
      const blocked=filterDeferredScanCollisions(plan.blocked,deferredMoves).filter(item=>!(item.reason==="base-unavailable" && stagedPaths.has(item.path)));
      const missing=plan.missing.filter(item=>!pendingIds.has(item.fileId) && !deferredSources.has(item.path)),newPaths=plan.newPaths.filter(path=>!destinations.has(path));
      if(blocked.length || missing.length || plan.excluded.length)throw new LocalScanReviewError("files",[...blocked,...missing.map(item=>({path:item.path,reason:"missing"})),...plan.excluded.map(item=>({path:item.path,reason:"excluded"}))]);
      if(newPaths.length && !options.approveNew)throw new Error("New notes require approval");
      const binaryPending=new Set([...pendingPaths].filter(path=>!path.toLowerCase().endsWith(".md")));
      const binaryPlan=binary?await scanAttachments(binary.source,catalog,indexFor,configDir,binaryPending,deferredMoves):null;check();
      if(binaryPlan?.missing.length)throw new LocalScanReviewError("attachments",binaryPlan.missing.map(path=>({path,reason:"missing"})));
      if(binaryPlan?.newPaths.length && !options.approveNew)throw new Error("New attachments require approval");
      // Opt-in only for the experimental v2 engine. Folder application and
      // protocol transition are not yet available to the product UI.
      let newFolders:string[]=[];
      if(options.queueEmptyFolders){
        if(deferredPaths.length)throw new Error("Observed path changes require reconciliation before folder scan");
        const snapshot=await options.folderSource.listEntries();check();
        if(!Array.isArray(snapshot) || snapshot.length>10000)throw new Error("Vault scan limit exceeded");
        const ancestors=new Set<string>(),visible=new Map<string,Array<{path:string;kind:"file"|"folder"}>>();
        for(const item of snapshot){
          if(!item || typeof item.path!=="string" || (item.kind!=="file" && item.kind!=="folder") || item.path.length>4096 || item.path.includes("\0"))throw new Error("Invalid vault path snapshot");
          if(item.path==="" || item.path==="/")continue;
          if(item.path.startsWith("/") || item.path.includes("\\") || item.path.split("/").some(part=>!part || part==="." || part===".."))throw new Error("Invalid vault path snapshot");
          const key=item.path.normalize("NFC").toLowerCase();let slash=key.indexOf("/");
          const matches=visible.get(key)??[];matches.push(item);visible.set(key,matches);
          while(slash!==-1){ancestors.add(key.slice(0,slash));slash=key.indexOf("/",slash+1);}
        }
        // A missing or resurrected tracked folder cannot be interpreted as a
        // delete or restore. Keep the existing identity for explicit review.
        for(const entry of entries){
          if(entry.kind!=="folder" || pendingIds.has(entry.fileId))continue;
          const index=await (await folderIndexFor(entry.fileId)).get();check();
          if(!index || index.path!==entry.path)throw new Error("Folder base unavailable");
          const matches=visible.get(collisionKey(entry.path,configDir))??[];
          if(matches.length>1 || (matches.length===1 && (matches[0].kind!=="folder" || matches[0].path!==entry.path)))throw new Error("Folder path collision requires review");
          if(index.deleted ? matches.length!==0 : matches.length!==1)throw new Error("Tracked folder change requires review");
        }
        const candidates=snapshot.filter(item=>item.kind==="folder" && item.path!=="" && item.path!=="/" && !excludedPath(item.path,configDir));
        const tracked=new Map(entries.map(entry=>[collisionKey(entry.path,configDir),entry]));
        for(const item of candidates){
          const key=collisionKey(item.path,configDir),existing=tracked.get(key);
          if(existing && (existing.kind!=="folder" || existing.path!==item.path))throw new Error("Folder path collision requires review");
          if(existing)continue;
          // Count excluded descendants too: a folder containing only excluded
          // files is not empty and must never be represented as such.
          if(ancestors.has(key))continue;
          await verifyResolvedFolderPath(options.folderSource,{version:4,type:"folder",action:"create",path:item.path},configDir,true);check();
          newFolders.push(item.path);
        }
        if(newFolders.length && !options.approveNew)throw new Error("New folders require approval");
      }
      for(const path of newFolders){
        check();const observedNow=await pathJournal.snapshot(),lockedNow=await locked.snapshot();check();
        if(observedNow.overflowed || observedNow.events.length || lockedNow.dirty)throw new Error("Observed path changes require reconciliation before folder scan");
        await enqueueReviewedFolderOperation(folderOptions,{version:4,type:"folder",action:"create",path},2);
      }
      for(let i=0;i<newPaths.length;i+=maxNewNoteBatch){check();await enqueueNewMarkdownBatch(source,catalog,indexFor,journal,contentKey,vaultId,newPaths.slice(i,i+maxNewNoteBatch),options.approveNew,configDir,{deviceId},options.isActive);}
      for(const path of plan.modified.filter(item=>!pendingIds.has(item.fileId)).map(item=>item.path)){check();await enqueueLocalMarkdown(source,catalog,indexFor,journal,contentKey,vaultId,path,options.approveNew,configDir,{deviceId});}
      if(binary && binaryPlan){for(const path of [...binaryPlan.newPaths,...binaryPlan.modified]){check();await enqueueAttachment(binary.source,catalog,indexFor,journal,contentKey,vaultId,path,options.approveNew,configDir,{deviceId});}}
    }
  }).run();check();
}
