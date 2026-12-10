// Synthetic benchmark. No network, Obsidian vault or user data.
import { performance } from "node:perf_hooks";
import { mkdtemp,mkdir,readFile,writeFile,access,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importVaultRoot,deriveDeviceKey } from "./src/key-derivation.ts";
import { EncryptedIndex } from "./src/encrypted-index.ts";
import { EncryptedCatalog } from "./src/catalog.ts";
import { OperationJournal } from "./src/queue.ts";
import { enqueueLocalMarkdown,enqueueNewMarkdownBatch } from "./src/local-upload.ts";
import { maxNewNoteBatch } from "./src/batch-limits.ts";
import { ObsidianJournalStorage } from "./src/obsidian-storage.ts";
import { OutgoingIndexer } from "./src/outgoing-indexer.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage {data=null;reads=0;writes=0;bytes=0;async read(){this.reads++;return this.data;}async replace(value){this.writes++;this.bytes+=new TextEncoder().encode(value).byteLength;this.data=value;}}
class CountedStorage {reads=0;writes=0;bytes=0;constructor(inner){this.inner=inner;}async read(){this.reads++;return this.inner.read();}async replace(value){this.writes++;this.bytes+=new TextEncoder().encode(value).byteLength;return this.inner.replace(value);}}
const batch=process.argv.includes("--batch"),disk=process.argv.includes("--disk"),prepare=process.argv.includes("--prepare"),prepareBatch=process.argv.includes("--prepare-batch"),requested=process.argv.slice(2).filter(value=>!["--batch","--disk","--prepare","--prepare-batch"].includes(value)).map(Number),sizes=requested.length?requested:[50,100,200];
if(sizes.some(n=>!Number.isSafeInteger(n)||n<1||n>1000) || new Set(sizes).size!==sizes.length)throw new Error("Use distinct sizes between 1 and 1000");
const temp=disk?await mkdtemp(join(tmpdir(),"jasync-benchmark-")):null;
try{
for(const count of sizes){
  if(temp)await mkdir(join(temp,`run-${count}`),{recursive:true});
  const adapter=temp?{exists:async path=>{try{await access(join(temp,`run-${count}`,path));return true;}catch(error){if(error.code==="ENOENT")return false;throw error;}},read:path=>readFile(join(temp,`run-${count}`,path),"utf8"),write:(path,value)=>writeFile(join(temp,`run-${count}`,path),value,"utf8")}:null;
  if(temp)await mkdir(join(temp,`run-${count}`,"journal"));
  const makeStorage=prefix=>adapter?new CountedStorage(new ObsidianJournalStorage(adapter,"journal",prefix)):new Storage();
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
  const [content,indexKey,catalogKey]=await Promise.all(["content","index","catalog"].map(purpose=>deriveDeviceKey(root,vault,device,purpose)));
  const catalogStore=makeStorage("catalog"),queueStore=makeStorage("queue"),catalog=new EncryptedCatalog(catalogStore,catalogKey,vault,device),journal=await OperationJournal.load(queueStore),stores=new Map();
  const indexFor=async id=>{if(!stores.has(id))stores.set(id,makeStorage(`index-${id.replaceAll("-","")}`));return new EncryptedIndex(stores.get(id),indexKey,vault,id);};
  const paths=Array.from({length:count},(_,i)=>`synthetic-${i}.md`);let listings=0;
  const source={list:async()=>{listings++;return paths;},readText:async()=>"synthetic note\n"};
  const started=performance.now();
  if(batch){for(let i=0;i<paths.length;i+=maxNewNoteBatch)await enqueueNewMarkdownBatch(source,catalog,indexFor,journal,content,vault,paths.slice(i,i+maxNewNoteBatch),true);}
  else for(const path of paths)await enqueueLocalMarkdown(source,catalog,indexFor,journal,content,vault,path,true);
  const elapsedMs=performance.now()-started;
  let prepareStats={};
  if(prepare || prepareBatch){
    const indexer=new OutgoingIndexer(vault,device,content,indexFor,catalog),beforeReads=catalogStore.reads,start=performance.now();
    const operations=await journal.pending();if(prepareBatch)await indexer.prepareAll(operations);else for(const operation of operations)await indexer.prepare(operation);
    prepareStats={prepareElapsedMs:Math.round(performance.now()-start),prepareCatalogReads:catalogStore.reads-beforeReads};
  }
  if(adapter){
    const reopened=await OperationJournal.load(makeStorage("queue"));
    const persisted=await new EncryptedCatalog(makeStorage("catalog"),catalogKey,vault,device).list();
    if(await reopened.pendingCount()!==count || persisted.length!==count)throw new Error("Synthetic disk state could not be reopened");
  }
  console.log(JSON.stringify({count,batch,disk,elapsedMs:Math.round(elapsedMs),listings,queueWrites:queueStore.writes,queueBytesWritten:queueStore.bytes,catalogReads:catalogStore.reads,catalogWrites:catalogStore.writes,catalogBytesWritten:catalogStore.bytes,pending:(await journal.pendingCount()),...prepareStats}));
}
}finally{if(temp)await rm(temp,{recursive:true,force:true});}
