/** Prevent two engines in this JavaScript process from opening independent
 * journal instances for the same device at once. This is not a filesystem or
 * cross-process lock; callers must still serialize all other vault activity. */
const active=new Set<string>();
export function claimVaultOperation(vaultId:string,deviceId:string):()=>void{
  const key=JSON.stringify([vaultId,deviceId]);
  if(active.has(key))throw new Error("Vault operation already in progress");
  active.add(key);let released=false;
  return ()=>{if(!released){released=true;active.delete(key);}};
}
