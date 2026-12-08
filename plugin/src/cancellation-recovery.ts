import type { OperationJournal,PendingOperation } from "./queue";

/** Retry an already persisted cancellation. Never remove the operation here:
 * preserving its contents and reconciling the catalog are separate steps. */
export async function recoverCancellation(journal:OperationJournal,transport:{cancelOperation(id:string):Promise<void>},check:()=>void):Promise<PendingOperation|null>{
  check();const intent=await journal.cancellation();check();
  if(!intent)return null;
  if(!intent.confirmed){
    await transport.cancelOperation(intent.operation.operationId);check();
    await journal.confirmCancellation(intent.operation.operationId);check();
  }
  return intent.operation;
}
