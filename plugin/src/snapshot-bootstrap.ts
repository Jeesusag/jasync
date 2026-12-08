import { validRemoteRevision } from "./transport.ts";
import { parseUniqueJson } from "./unique-json.ts";
import type { SnapshotPage,RemoteRevision } from "./transport";
import type { AtomicStorage,OperationJournal } from "./queue";
import type { DownloadJournal,RevisionApplier } from "./download";

type State={version:1;cut:string;after:string;inflight:RemoteRevision|null;done:boolean;finished:boolean};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const cursor=/^(0|[1-9][0-9]{0,18})$/;
function validCut(value:unknown):value is string{return typeof value==="string" && cursor.test(value) && BigInt(value)<=9223372036854775807n;}
function parse(raw:string):State{
  const value:unknown=parseUniqueJson(raw);
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid snapshot journal");
  const s=value as Record<string,unknown>;
  if(Object.keys(s).sort().join(",")!=="after,cut,done,finished,inflight,version" || s.version!==1 || !validCut(s.cut) || typeof s.after!=="string" || (s.after!=="" && !uuid.test(s.after)) || typeof s.done!=="boolean" || typeof s.finished!=="boolean" || (s.done && s.inflight!==null) || (s.finished && !s.done))throw new Error("Invalid snapshot journal");
  if(s.inflight!==null && (!validRemoteRevision(s.inflight) || BigInt(s.inflight.cursor)>BigInt(s.cut) || (s.after!=="" && s.inflight.file_id<=s.after)))throw new Error("Invalid snapshot journal");
  return s as State;
}
export function snapshotPending(raw:string|null):boolean{return raw!==null && !parse(raw).finished;}
export function snapshotInflight(raw:string|null):RemoteRevision|null{
  if(raw===null)return null;const state=parse(raw);return state.finished || !state.inflight?null:{...state.inflight};
}
export function checkSnapshotCheckpoint(raw:string|null,cursorValue:string,downloadWasAbsent:boolean):void{
  if(raw===null)return;const state=parse(raw);
  if(state.finished && (downloadWasAbsent || BigInt(cursorValue)<BigInt(state.cut)))throw new Error("Snapshot download checkpoint is missing or rolled back");
}

/** The cursor is advanced only after each staged encrypted item is durable. */
export async function bootstrapSnapshot(storage:AtomicStorage,download:DownloadJournal,outgoing:OperationJournal,source:{snapshot(cut?:string,after?:string):Promise<SnapshotPage>},applier:RevisionApplier):Promise<void>{
  download.claim();
  try{
    let raw=await storage.read(),state=raw===null?null:parse(raw);
    const initial=download.snapshot();
    if(state?.finished)return;
    if(initial.cursor!=="0" || initial.inflight){
      if(!state || !state.done || initial.inflight || initial.cursor!==state.cut)throw new Error("Incomplete snapshot conflicts with download journal");
      await storage.replace(JSON.stringify({...state,finished:true}));return;
    }
    if((await outgoing.pending()).length)throw new Error("Local operation pending during snapshot");
    const persist=async(next:State)=>{await storage.replace(JSON.stringify(next));state=next;};
    if(!state){
      const page=await source.snapshot();
      if(!validCut(page.cut) || page.items.length>1 || (page.items.length===0 && (page.nextAfter!=="" || page.cut!=="0")) || (page.items.length===1 && (!validRemoteRevision(page.items[0]) || BigInt(page.items[0].cursor)>BigInt(page.cut) || page.nextAfter!==page.items[0].file_id)))throw new Error("Invalid snapshot page");
      await persist({version:1,cut:page.cut,after:"",inflight:page.items[0]??null,done:page.items.length===0,finished:false});
    }
    while(state && !state.done){
      if(state.inflight){
        const revision=state.inflight;await applier.apply(revision);await outgoing.advanceBase(revision.file_id,revision.cursor);
        await persist({...state,after:revision.file_id,inflight:null});
      }else{
        const page=await source.snapshot(state.cut,state.after || undefined);
        if(page.cut!==state.cut || page.items.length>1 || (page.items.length===0 && page.nextAfter!=="") || (page.items.length===1 && (!validRemoteRevision(page.items[0]) || BigInt(page.items[0].cursor)>BigInt(state.cut) || page.items[0].file_id<=state.after || page.nextAfter!==page.items[0].file_id)))throw new Error("Invalid snapshot page");
        await persist({...state,inflight:page.items[0]??null,done:page.items.length===0});
      }
    }
    if(!state || !state.done)throw new Error("Snapshot incomplete");
    await download.completeSnapshot(state.cut);
    await persist({...state,finished:true});
  }finally{download.release();}
}
