import type { Vault } from "obsidian";
import { ObsidianMarkdownVault } from "./obsidian-vault";
import { ObsidianJournalStorage } from "./obsidian-storage";
import { OperationJournal } from "./queue";
import { DownloadJournal,Downloader } from "./download";
import { Uploader } from "./upload";
import { seal } from "./crypto";
import { EncryptedIndex } from "./encrypted-index";
import { EncryptedApplyIntent } from "./apply-intent";
import { IndexedMarkdownApplier } from "./indexed-applier";
import { EncryptedCatalog } from "./catalog";
import type { DeviceLink } from "./link";
import type { KeySession } from "./key-session";
import type { Transport } from "./transport";
import type { MarkdownVault } from "./apply-markdown";
import { recordSyntheticProbeProof,recoverLatestSyntheticProbeProof } from "./synthetic-probe-recognition";
import { withVaultOperation } from "./vault-operation-lease";

function b64(bytes:Uint8Array):string {let raw="";for(let i=0;i<bytes.length;i+=0x8000)raw+=String.fromCharCode(...bytes.subarray(i,i+0x8000));return btoa(raw);}

/** One-file proof only: the guard refuses to touch any other vault path. */
export async function runSyntheticProbe(vault:Vault,link:DeviceLink,keys:KeySession,transport:Transport):Promise<string> {
  return withVaultOperation(link.vaultId,link.deviceId,()=>runProbe(vault,link,keys,transport));
}
async function runProbe(vault:Vault,link:DeviceLink,keys:KeySession,transport:Transport):Promise<string> {
  if(!keys.isUnlocked)throw new Error("Recovery key is locked");
  const sessionActive=keys.activeFor(link.vaultId),check=()=>{if(!sessionActive())throw new Error("Recovery key session closed");};check();
  const directory=`${vault.configDir}/plugins/jasync`,device=link.deviceId.replace(/-/g,"");
  const storage=(prefix:string)=>new ObsidianJournalStorage(vault.adapter,directory,prefix);
  const outgoing=await OperationJournal.load(storage(`syn-out-${device}`));
  if((await outgoing.pending()).length)throw new Error("Previous synthetic upload remains pending");
  const incoming=await DownloadJournal.load(storage(`syn-in-${device}`));
  if(incoming.snapshot().inflight)throw new Error("Previous synthetic download requires review");
  const indexKey=await keys.deviceKey(link.deviceId,"index"),intentKey=await keys.deviceKey(link.deviceId,"intent");
  const catalogKey=await keys.deviceKey(link.deviceId,"catalog");
  const proofContext={vaultId:link.vaultId,deviceId:link.deviceId,configDir:vault.configDir,indexKey,catalogKey,storage,check};
  await recoverLatestSyntheticProbeProof(proofContext,cursor=>transport.revision(cursor),id=>keys.deviceKey(id,"content"));
  check();
  const fileId=crypto.randomUUID(),operationId=crypto.randomUUID(),path=`jasync-test-${fileId}.md`;
  const writerKey=await keys.deviceKey(link.deviceId,"content");
  const plaintext=new TextEncoder().encode(JSON.stringify({version:1,path,content:"Nota sintética de prueba de Jasync.\n"}));
  let nonce:string,ciphertext:string;
  try { const envelope=await seal(writerKey,{vaultId:link.vaultId,fileId,operationId,baseRevision:"0",kind:"put"},plaintext);nonce=b64(envelope.nonce);ciphertext=b64(envelope.ciphertext); }
  finally {plaintext.fill(0);}
  check();
  await outgoing.enqueue({operationId,fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce,ciphertext});
  await new Uploader(outgoing,transport).flush();
  const underlying=new ObsidianMarkdownVault(vault);
  const guarded:MarkdownVault={
    allPaths:()=>underlying.allPaths(),
    createText:async(p,text)=>{if(p!==path)throw new Error("Non-probe file refused");await underlying.createText(p,text);},
    processText:async(p,fn)=>{if(p!==path)throw new Error("Non-probe file refused");await underlying.processText(p,fn);}
  };
  const catalog=new EncryptedCatalog(storage(`syn-cat-${device}`),catalogKey,link.vaultId,link.deviceId,vault.configDir);
  const applier=new IndexedMarkdownApplier(guarded,link.vaultId,id=>keys.deviceKey(id,"content"),
    async id=>new EncryptedIndex(storage(`syn-idx-${device}-${id.replace(/-/g,"")}`),indexKey,link.vaultId,id,vault.configDir),
    async id=>new EncryptedApplyIntent(storage(`syn-int-${device}-${id.replace(/-/g,"")}`),intentKey,link.vaultId,id,vault.configDir),vault.configDir,catalog);
  await new Downloader(incoming,transport,applier).drain();
  if(!underlying.allPaths().includes(path))throw new Error("Synthetic file was not recovered");
  const cursor=await outgoing.confirmedBase(fileId);
  await recordSyntheticProbeProof(proofContext,
    {cursor,file_id:fileId,operation_id:operationId,device_id:link.deviceId,base_revision:"0",kind:"put",protocol_version:1,nonce,ciphertext},
    {path,content:"Nota sintética de prueba de Jasync.\n",deleted:false,format:"markdown"});
  return path;
}
