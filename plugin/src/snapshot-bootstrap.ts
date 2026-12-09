import { validRemoteRevision } from "./transport.ts";
import { validCompatibleRevision } from "./transport-v2.ts";
import { parseUniqueJson } from "./unique-json.ts";
import { sameEncryptedRevision } from "./revision-identity.ts";
import { revisionAnchor,verifyConfirmedRevision } from "./download.ts";
import { isCanonicalBase64 } from "./base64.ts";
import type { RemoteRevision } from "./transport";
import type { CompatibleRevision } from "./transport-v2";
import type { AtomicStorage,OperationJournal } from "./queue";
import type { DownloadJournal,RevisionApplier } from "./download";

type State<T extends CompatibleRevision>={version:1;cut:string;after:string;inflight:T|null;done:boolean;finished:boolean;cut_anchor?:string|null};
type SnapshotSource<T extends CompatibleRevision>={snapshot(cut?:string,after?:string):Promise<{cut:string;items:T[];nextAfter:string}>;revision?(cursor:string):Promise<T>;verifyRevision?(revision:T):Promise<void>;vaultCursor?():Promise<string>};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const cursor=/^(0|[1-9][0-9]{0,18})$/;
function validCut(value:unknown):value is string{return typeof value==="string" && cursor.test(value) && BigInt(value)<=9223372036854775807n;}
function parse(raw:string,allowV2=false):{state:State<CompatibleRevision>;v2:boolean}{
  const value:unknown=parseUniqueJson(raw);
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid snapshot journal");
  const s=value as Record<string,unknown>;
  const keys=Object.keys(s).filter(key=>key!=="cut_anchor").sort().join(",");
  const legacy=keys==="after,cut,done,finished,inflight,version" && s.version===1;
  const current=allowV2 && keys==="after,cut,done,finished,inflight,protocol,version" && s.version===2 && s.protocol===2;
  if("cut_anchor" in s && s.cut_anchor!==null && (typeof s.cut_anchor!=="string" || !/^[A-Za-z0-9+/]{43}=$/.test(s.cut_anchor) || !isCanonicalBase64(s.cut_anchor) || s.cut==="0"))throw new Error("Invalid snapshot journal");
  if(s.finished===true && s.cut!=="0" && s.cut_anchor===null)throw new Error("Invalid snapshot journal");
  if((!legacy && !current) || !validCut(s.cut) || typeof s.after!=="string" || (s.after!=="" && !uuid.test(s.after)) || typeof s.done!=="boolean" || typeof s.finished!=="boolean" || (s.done && s.inflight!==null) || (s.finished && !s.done))throw new Error("Invalid snapshot journal");
  // A nonzero cut necessarily contains at least one file revision. The
  // initial page is staged before it can be applied, and completing a page
  // always records its file ID. Reject impossible checkpoints rather than
  // treating a damaged empty inventory as a complete snapshot.
  if((s.cut==="0" && (!s.done || s.after!=="" || s.inflight!==null)) || (s.cut!=="0" && s.after==="" && (s.done || s.inflight===null)))throw new Error("Invalid snapshot journal");
  if(s.inflight!==null){
    if(!(current?validCompatibleRevision(s.inflight):validRemoteRevision(s.inflight)))throw new Error("Invalid snapshot journal");
    const item=s.inflight as CompatibleRevision;
    if(BigInt(item.cursor)>BigInt(s.cut) || (s.after!=="" && item.file_id<=s.after))throw new Error("Invalid snapshot journal");
  }
  return {state:{version:1,cut:s.cut,after:s.after,inflight:s.inflight as CompatibleRevision|null,done:s.done,finished:s.finished,...("cut_anchor" in s?{cut_anchor:s.cut_anchor as string|null}:{})},v2:current};
}
export function snapshotPending(raw:string|null):boolean{return raw!==null && !parse(raw).state.finished;}
export function snapshotInflight(raw:string|null):RemoteRevision|null{
  if(raw===null)return null;const state=parse(raw).state;return state.finished || !state.inflight?null:{...state.inflight} as RemoteRevision;
}
type Anchor={cursor:string;digest:string}|null;
function assertMatchingAnchor(state:State<CompatibleRevision>,cursorValue:string,anchor:Anchor):void{
  if(state.cut_anchor && cursorValue===state.cut && (anchor?.cursor!==state.cut || anchor.digest!==state.cut_anchor))throw new Error("Snapshot cut anchor differs from download journal");
}
export function checkSnapshotCheckpoint(raw:string|null,cursorValue:string,downloadWasAbsent:boolean,anchor:Anchor):void{
  if(raw===null)return;const state=parse(raw).state;
  if(state.finished && (downloadWasAbsent || BigInt(cursorValue)<BigInt(state.cut)))throw new Error("Snapshot download checkpoint is missing or rolled back");
  if(state.finished)assertMatchingAnchor(state,cursorValue,anchor);
}
export function snapshotPendingV2(raw:string|null):boolean{return raw!==null && !parse(raw,true).state.finished;}
export function snapshotInflightV2(raw:string|null):CompatibleRevision|null{
  if(raw===null)return null;const state=parse(raw,true).state;return state.finished || !state.inflight?null:{...state.inflight};
}
export function checkSnapshotCheckpointV2(raw:string|null,cursorValue:string,downloadWasAbsent:boolean,anchor:Anchor):void{
  if(raw===null)return;const state=parse(raw,true).state;
  if(state.finished && (downloadWasAbsent || BigInt(cursorValue)<BigInt(state.cut)))throw new Error("Snapshot download checkpoint is missing or rolled back");
  if(state.finished)assertMatchingAnchor(state,cursorValue,anchor);
}
/** The saved cut remains independent evidence after incremental progress. */
export async function verifySnapshotCut<T extends CompatibleRevision>(raw:string|null,source:{revision(cursor:string):Promise<T>},allowV2:boolean):Promise<void>{
  if(raw===null)return;const state=parse(raw,allowV2).state;
  if(!state.finished || !state.cut_anchor)return;
  const remote=await source.revision(state.cut);
  if(!(allowV2?validCompatibleRevision(remote):validRemoteRevision(remote)) || remote.cursor!==state.cut || await revisionAnchor(remote)!==state.cut_anchor)throw new Error("Server revision differs from snapshot cut; recovery required");
}

/** The cursor is advanced only after each staged encrypted item is durable. */
export async function bootstrapSnapshot(storage:AtomicStorage,download:DownloadJournal,outgoing:OperationJournal,source:SnapshotSource<RemoteRevision>,applier:RevisionApplier):Promise<void>{
  return bootstrap(storage,download,outgoing,source,applier,false);
}
/** Only call after verifying the irreversible server protocol transition. */
export async function bootstrapSnapshotV2(storage:AtomicStorage,download:DownloadJournal<CompatibleRevision>,outgoing:OperationJournal,source:SnapshotSource<CompatibleRevision>,applier:RevisionApplier<CompatibleRevision>):Promise<void>{
  return bootstrap(storage,download,outgoing,source,applier,true);
}
async function bootstrap<T extends CompatibleRevision>(storage:AtomicStorage,download:DownloadJournal<T>,outgoing:OperationJournal,source:SnapshotSource<T>,applier:RevisionApplier<T>,allowV2:boolean):Promise<void>{
  if(download.protocolVersion()!==(allowV2?2:1))throw new Error("Snapshot protocol differs from download journal");
  download.claim();
  try{
    const raw=await storage.read(),parsed=raw===null?null:parse(raw,allowV2);
    let state=parsed?.state as State<T>|undefined;
    const initial=download.snapshot();
    const persist=async(next:State<T>)=>{await storage.replace(JSON.stringify(allowV2?{...next,version:2,protocol:2}:next));state=next;};
    const checkCut=async(cut:string)=>{if(source.vaultCursor){const current=await source.vaultCursor();if(!validCut(current) || BigInt(current)<BigInt(cut))throw new Error("Server cursor is behind snapshot; recovery required");}};
    if(state?.finished){
      if(allowV2 && BigInt(initial.cursor)<BigInt(state.cut))throw new Error("Snapshot download checkpoint is missing or rolled back");
      assertMatchingAnchor(state,initial.cursor,download.confirmedAnchor());
      if(allowV2 && !parsed?.v2)await persist(state);
      return;
    }
    if(initial.cursor!=="0" || initial.inflight){
      if(!state || !state.done || initial.inflight || initial.cursor!==state.cut)throw new Error("Incomplete snapshot conflicts with download journal");
      if(state.cut!=="0" && state.cut_anchor===null)throw new Error("Snapshot cut revision missing; recovery required");
      if(state.cut_anchor && download.confirmedAnchor()?.digest!==state.cut_anchor)throw new Error("Snapshot cut anchor differs from download journal");
      await checkCut(state.cut);
      if(source.revision)await verifyConfirmedRevision(download,{revision:cursor=>source.revision!(cursor)});
      await persist({...state,finished:true});return;
    }
    if((await outgoing.pending()).length)throw new Error("Local operation pending during snapshot");
    if(state && allowV2 && !parsed?.v2)await persist(state);
    const valid=(item:unknown):item is T=>allowV2?validCompatibleRevision(item):validRemoteRevision(item);
    if(!state){
      const page=await source.snapshot();
      if(!validCut(page.cut) || page.items.length>1 || (page.items.length===0 && (page.nextAfter!=="" || page.cut!=="0")) || (page.items.length===1 && (!valid(page.items[0]) || BigInt(page.items[0].cursor)>BigInt(page.cut) || page.nextAfter!==page.items[0].file_id)))throw new Error("Invalid snapshot page");
      await persist({version:1,cut:page.cut,after:"",inflight:page.items[0]??null,done:page.items.length===0,finished:false,cut_anchor:null});
    }
    while(state && !state.done){
      if(state.inflight){
        const revision={...state.inflight};
        const verify=async()=>{
          if(source.verifyRevision)await source.verifyRevision({...revision});
          else if(source.revision){const remote=await source.revision(revision.cursor);if(!valid(remote) || !sameEncryptedRevision(remote,revision))throw new Error("Server revision differs from staged snapshot; recovery required");}
        };
        await verify();await applier.apply({...revision});await verify();
        await outgoing.advanceBase(revision.file_id,revision.cursor);
        const cutAnchor=revision.cursor===state.cut?await revisionAnchor(revision):state.cut_anchor;
        await persist({...state,after:revision.file_id,inflight:null,...(cutAnchor!==undefined?{cut_anchor:cutAnchor}:{})});
      }else{
        const page=await source.snapshot(state.cut,state.after || undefined);
        if(page.cut!==state.cut || page.items.length>1 || (page.items.length===0 && page.nextAfter!=="") || (page.items.length===1 && (!valid(page.items[0]) || BigInt(page.items[0].cursor)>BigInt(state.cut) || page.items[0].file_id<=state.after || page.nextAfter!==page.items[0].file_id)))throw new Error("Invalid snapshot page");
        await persist({...state,inflight:page.items[0]??null,done:page.items.length===0});
      }
    }
    if(!state || !state.done)throw new Error("Snapshot incomplete");
    if(state.cut!=="0" && state.cut_anchor===null)throw new Error("Snapshot cut revision missing; recovery required");
    await checkCut(state.cut);
    if(state.cut_anchor && source.revision){const remote=await source.revision(state.cut);if(!valid(remote) || remote.cursor!==state.cut || await revisionAnchor(remote)!==state.cut_anchor)throw new Error("Server revision differs from snapshot cut; recovery required");}
    await download.completeSnapshot(state.cut,state.cut_anchor??undefined);
    await persist({...state,finished:true});
  }finally{download.release();}
}
