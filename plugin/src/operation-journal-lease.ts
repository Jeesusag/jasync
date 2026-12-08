/** Serializes upload and remote application that share one journal object.
 * The owner must still serialize other vault mutations and journal instances. */
const active=new WeakSet<object>();
export function claimOperationJournal(journal:object,message:string):()=>void{
  if(active.has(journal))throw new Error(message);
  active.add(journal);
  return ()=>{active.delete(journal);};
}
