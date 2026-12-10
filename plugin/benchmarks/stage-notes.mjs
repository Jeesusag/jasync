// Synthetic in-memory staging benchmark. No vault, server, or user data is read.
import assert from "node:assert/strict";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { OperationJournal } from "../src/queue.ts";
import { enqueueNewMarkdownBatch } from "../src/local-upload.ts";
import { maxNewNoteBatch } from "../src/batch-limits.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage {
  data=null;writes=0;bytes=0;
  async read(){return this.data;}
  async replace(value){this.writes++;this.bytes+=Buffer.byteLength(value);this.data=value;}
}
async function run(count){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
  const [content,indexKey,catalogKey]=await Promise.all(["content","index","catalog"].map(p=>deriveDeviceKey(root,vault,device,p)));
  const queue=new Storage(),catalogStore=new Storage(),indexes=new Map();
  const indexFor=async id=>{if(!indexes.has(id))indexes.set(id,new Storage());return new EncryptedIndex(indexes.get(id),indexKey,vault,id);};
  const catalog=new EncryptedCatalog(catalogStore,catalogKey,vault,device),journal=await OperationJournal.load(queue);
  const paths=Array.from({length:count},(_,i)=>`synthetic/note-${String(i).padStart(5,"0")}.md`);
  const source={list:async()=>paths,readText:async path=>`Synthetic fixture: ${path}\n${"x".repeat(256)}\n`};
  const start=performance.now(),cpu=process.cpuUsage(),rss=process.memoryUsage().rss;
  for(let i=0;i<count;i+=maxNewNoteBatch)await enqueueNewMarkdownBatch(source,catalog,indexFor,journal,content,vault,paths.slice(i,i+maxNewNoteBatch),true);
  const elapsed=performance.now()-start,used=process.cpuUsage(cpu),rssDelta=process.memoryUsage().rss-rss;
  assert.equal((await (await OperationJournal.load(queue)).pending()).length,count);
  assert.equal((await catalog.list()).length,count);
  return {ms:Math.round(elapsed),cpuMs:Math.round((used.user+used.system)/1000),endRssDeltaBytes:rssDelta,queueWrites:queue.writes,queueBytes:queue.bytes,catalogWrites:catalogStore.writes,catalogBytes:catalogStore.bytes};
}
const samples=Number(process.argv[2]??3);
if(!Number.isSafeInteger(samples) || samples<1 || samples>20)throw new Error("Samples must be an integer from 1 to 20");
const result={scenario:"initial staging of synthetic Markdown in memory; no network or disk",node:process.version,platform:process.platform,arch:process.arch,cpus:os.cpus().length,batchLimit:maxNewNoteBatch,samples,results:[]};
for(const count of [128,512,1024]){
  const runs=[];for(let i=0;i<samples;i++)runs.push(await run(count));
  const sorted=runs.map(r=>r.ms).sort((a,b)=>a-b),percentile=p=>sorted[Math.ceil(p*sorted.length)-1];
  result.results.push({count,p50Ms:percentile(.5),p95Ms:percentile(.95),runs});
}
console.log(JSON.stringify(result,null,2));
