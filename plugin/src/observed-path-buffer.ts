export type ObservedPathEvent=({type:"move"|"folder-move";from:string;to:string}|{type:"delete"|"folder-delete";path:string})&{deferred?:boolean};
export type ObservedPathResult="recorded"|"untracked"|"review"|"deferred";

/** One owner serializes attempts. Failed or ambiguous events stay at the head
 * in memory; this buffer does not claim durability across application exit. */
export async function attemptObservedPath(queue:ObservedPathEvent[],action:(event:ObservedPathEvent)=>Promise<ObservedPathResult>):Promise<ObservedPathResult>{
  const event=queue.shift();if(!event)throw new Error("No observed path event");
  try{
    const result=await action(event);
    if(result==="deferred" || result==="review"){
      if(result==="deferred")event.deferred=true;
      queue.unshift(event);
    }
    return result;
  }catch(error){queue.unshift(event);throw error;}
}
