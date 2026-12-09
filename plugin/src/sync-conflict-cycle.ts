import { LocalConflict } from "./apply-markdown.ts";
import { PendingRevisionConflict } from "./coordinated-applier.ts";
import { preserveLocalConflict } from "./resolve-conflict.ts";
import { syncMarkdown } from "./sync-engine.ts";
import type { SyncEngineOptions } from "./sync-engine";

/** Preserve authenticated Markdown conflicts before retrying. Other conflict
 * types remain stopped for review. Bound retries to avoid a busy loop. */
export async function syncWithConflictCopies(options:SyncEngineOptions,onPreserved:(copies:string)=>void):Promise<void>{
  for(let attempts=0;;attempts++){
    try{await syncMarkdown(options);return;}
    catch(error){
      if(!(error instanceof PendingRevisionConflict) && !(error instanceof LocalConflict && error.message==="File changed locally"))throw error;
      if(attempts>=3)throw error;
      // This verifies the staged revision and preserves the local bytes before
      // changing the original. Unsupported binary conflicts fail closed.
      const copies=await preserveLocalConflict(options);
      onPreserved(copies);
    }
  }
}
