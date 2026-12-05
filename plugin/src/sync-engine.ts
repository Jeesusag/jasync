import { OperationJournal } from "./queue.ts";
import { DownloadJournal,Downloader } from "./download.ts";
import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { EncryptedApplyIntent } from "./apply-intent.ts";
import { IndexedMarkdownApplier } from "./indexed-applier.ts";
import { CoordinatedApplier } from "./coordinated-applier.ts";
import { OutgoingIndexer } from "./outgoing-indexer.ts";
import { enqueueLocalMarkdown } from "./local-upload.ts";
import { scanMarkdown } from "./scan.ts";
import { Uploader } from "./upload.ts";
import { SyncCycle } from "./sync-cycle.ts";
import type { AtomicStorage } from "./queue";
import type { MarkdownVault } from "./apply-markdown";
import type { LocalSource } from "./local-upload";
import type { Transport } from "./transport";

export type SyncEngineOptions={
  vaultId:string;deviceId:string;configDir:string;source:LocalSource;vault:MarkdownVault;
  storage:(prefix:string)=>AtomicStorage;transport:Transport;
  deviceKey:(deviceId:string,purpose:"content"|"index"|"intent"|"catalog")=>Promise<CryptoKey>;
  isActive:()=>boolean;approveNew:boolean;
};

/** One engine instance owns a vault. It does not infer deletions or moves. */
export async function syncMarkdown(options:SyncEngineOptions):Promise<void>{
  const {vaultId,deviceId,configDir,source,transport}=options;
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  const storage=(prefix:string):AtomicStorage=>{
    const raw=options.storage(prefix);
    return {read:async()=>{check();const value=await raw.read();check();return value;},replace:async value=>{check();await raw.replace(value);check();}};
  };
  const suffix=deviceId.replace(/-/g,"");
  check();
  const [contentKey,indexKey,intentKey,catalogKey]=await Promise.all((["content","index","intent","catalog"] as const).map(p=>options.deviceKey(deviceId,p)));
  check();
  const journal=await OperationJournal.load(storage(`out-${suffix}`));
  const downloads=await DownloadJournal.load(storage(`in-${suffix}`));
  const catalog=new EncryptedCatalog(storage(`cat-${suffix}`),catalogKey,vaultId,deviceId,configDir);
  const indexFor=async(id:string)=>new EncryptedIndex(storage(`idx-${suffix}-${id.replace(/-/g,"")}`),indexKey,vaultId,id,configDir);
  const intentFor=async(id:string)=>new EncryptedApplyIntent(storage(`int-${suffix}-${id.replace(/-/g,"")}`),intentKey,vaultId,id,configDir);
  const safeVault:MarkdownVault={
    allPaths:()=>{check();return options.vault.allPaths();},
    createText:async(path,text)=>{check();await options.vault.createText(path,text);},
    processText:async(path,fn)=>{check();await options.vault.processText(path,current=>{check();return fn(current);});}
  };
  const inner=new IndexedMarkdownApplier(safeVault,vaultId,async id=>{check();return options.deviceKey(id,"content");},indexFor,intentFor,configDir,catalog);
  const downloader=new Downloader(downloads,transport,new CoordinatedApplier(inner,journal));
  const uploader=new Uploader(journal,transport,new OutgoingIndexer(vaultId,deviceId,contentKey,indexFor,catalog));
  const cycle=new SyncCycle({
    download:async()=>{let count:number;do{check();count=await downloader.drain(1000);}while(count===1000);},
    upload:async()=>{let remaining:number;do{check();remaining=(await uploader.flush(1000)).remaining;}while(remaining>0);},
    queueLocal:async()=>{
      check();const plan=await scanMarkdown(source,catalog,indexFor,true,configDir);check();
      if(plan.blocked.length || plan.missing.length || plan.excluded.length)throw new Error("Local files require review before synchronization");
      if(plan.newPaths.length && !options.approveNew)throw new Error("New notes require approval");
      for(const path of [...plan.newPaths,...plan.modified.map(item=>item.path)]){
        check();await enqueueLocalMarkdown(source,catalog,indexFor,journal,contentKey,vaultId,path,options.approveNew,configDir);
      }
    }
  });
  await cycle.run();check();
}
