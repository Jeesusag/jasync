// Synthetic in-memory benchmark. No network, Obsidian vault or user data.
import { performance } from "node:perf_hooks";
import { importVaultRoot,deriveDeviceKey } from "./src/key-derivation.ts";
import { EncryptedIndex } from "./src/encrypted-index.ts";
import { EncryptedCatalog } from "./src/catalog.ts";
import { OperationJournal } from "./src/queue.ts";
import { enqueueLocalMarkdown,enqueueNewMarkdownBatch } from "./src/local-upload.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage {data=null;reads=0;writes=0;bytes=0;async read(){this.reads++;return this.data;}async replace(value){this.writes++;this.bytes+=new TextEncoder().encode(value).byteLength;this.data=value;}}
const batch=process.argv.includes("--batch"),requested=process.argv.slice(2).filter(value=>value!=="--batch").map(Number),sizes=requested.length?requested:[50,100,200];
if(sizes.some(n=>!Number.isSafeInteger(n)||n<1||n>1000))throw new Error("Use sizes between 1 and 1000");
for(const count of sizes){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
  const [content,indexKey,catalogKey]=await Promise.all(["content","index","catalog"].map(purpose=>deriveDeviceKey(root,vault,device,purpose)));
  const catalogStore=new Storage(),queueStore=new Storage(),catalog=new EncryptedCatalog(catalogStore,catalogKey,vault,device),journal=await OperationJournal.load(queueStore),stores=new Map();
  const indexFor=async id=>{if(!stores.has(id))stores.set(id,new Storage());return new EncryptedIndex(stores.get(id),indexKey,vault,id);};
  const paths=Array.from({length:count},(_,i)=>`synthetic-${i}.md`);let listings=0;
  const source={list:async()=>{listings++;return paths;},readText:async()=>"synthetic note\n"};
  const started=performance.now();
  if(batch){for(let i=0;i<paths.length;i+=16)await enqueueNewMarkdownBatch(source,catalog,indexFor,journal,content,vault,paths.slice(i,i+16),true);}
  else for(const path of paths)await enqueueLocalMarkdown(source,catalog,indexFor,journal,content,vault,path,true);
  const elapsedMs=performance.now()-started;
  console.log(JSON.stringify({count,batch,elapsedMs:Math.round(elapsedMs),listings,queueWrites:queueStore.writes,queueBytesWritten:queueStore.bytes,catalogReads:catalogStore.reads,catalogWrites:catalogStore.writes,catalogBytesWritten:catalogStore.bytes,pending:(await journal.pendingCount())}));
}
