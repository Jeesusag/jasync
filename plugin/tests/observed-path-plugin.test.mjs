import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { ObsidianJournalStorage } from "../src/obsidian-storage.ts";
import { recordSyncTime } from "../src/sync-time.ts";
import { DownloadJournal } from "../src/download.ts";
import { OperationJournal } from "../src/queue.ts";

const stub=`
export class TFile {constructor(path){this.path=path;}}
export class TFolder {constructor(path,children=[]){this.path=path;this.children=children;}}
globalThis.__jasyncTestFile=TFile;
globalThis.__jasyncTestFolder=TFolder;
export class Plugin {
  constructor(app){this.app=app;this.commands=new Map();}
  addStatusBarItem(){return {setText(value){globalThis.__jasyncStatus=value;}};} addSettingTab(){} addCommand(command){this.commands.set(command.id,command);}
  registerEvent(){} registerDomEvent(_target,name,callback){globalThis.__jasyncDomEvents.set(name,callback);} registerInterval(){} async loadData(){return null;}
}
export class App {} export class Modal {
  constructor(){this.lines=[];this.titleEl={setText:value=>{this.title=value;}};this.contentEl={createEl:(_tag,options)=>{this.lines.push(options.text);}};}
  open(){globalThis.__jasyncLastModal={title:this.title,lines:this.lines};} close(){}
} export class Notice {constructor(message){globalThis.__jasyncLastNotice=message;}} export class Setting {}
export class PluginSettingTab {constructor(app,plugin){this.app=app;this.plugin=plugin;}}
`;
const bundled=await build({entryPoints:[new URL("../src/main.ts",import.meta.url).pathname],bundle:true,write:false,platform:"node",format:"cjs",plugins:[{name:"mock-obsidian",setup(builder){
  builder.onResolve({filter:/^obsidian$/},()=>({path:"mock",namespace:"mock-obsidian"}));
  builder.onLoad({filter:/.*/,namespace:"mock-obsidian"},()=>({contents:stub,loader:"js"}));
}}]});
const moduleObject={exports:{}};new Function("module","exports",bundled.outputFiles[0].text)(moduleObject,moduleObject.exports);
const Plugin=moduleObject.exports.default;

async function setup(){
  const oldWindow=globalThis.window,oldDocument=globalThis.document;
  globalThis.__jasyncDomEvents=new Map();
  const timers=[];globalThis.window={setTimeout:fn=>{timers.push(fn);return timers.length;},clearTimeout(){},setInterval:()=>1};
  globalThis.document={visibilityState:"visible"};
  const files=new Map(),handlers=new Map();let fail=false,writeGate=null,writeStarted=null;
  const adapter={exists:async path=>files.has(path),read:async path=>{if(!files.has(path))throw new Error("missing");return files.get(path);},write:async(path,value)=>{if(writeGate){writeStarted?.();await writeGate;}if(fail)throw new Error("disk full");files.set(path,value);}};
  const app={vault:{adapter,configDir:".obsidian",on:(name,fn)=>{handlers.set(name,fn);return {};},getFiles:()=>[],getAllLoadedFiles:()=>[]},workspace:{onLayoutReady:fn=>fn()},secretStorage:{getSecret:()=>"A".repeat(43)}};
  const plugin=new Plugin(app);await plugin.onload();
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const session={isUnlocked:true,generation:0,deviceKey:async()=>key,lock(){this.isUnlocked=false;this.generation++;},activeFor(){const generation=this.generation,unlocked=this.isUnlocked;return ()=>unlocked && this.isUnlocked && this.generation===generation;}};plugin.keySession=session;
  plugin.deviceLink={serverUrl:"https://example.test",vaultId:"10000000-0000-4000-8000-000000000001",deviceId:"20000000-0000-4000-8000-000000000001",secretId:"jasync-20000000000040008000000000000001"};
  return {plugin,session,handlers,files,runTimer:()=>{const fn=timers.shift();if(!fn)throw new Error("missing timer");fn();},failWrites:value=>{fail=value;},holdWrites:()=>{let release;writeGate=new Promise(resolve=>{release=resolve;});const done=()=>{writeGate=null;release();};done.entered=new Promise(resolve=>{writeStarted=resolve;});return done;},restore:()=>{globalThis.window=oldWindow;globalThis.document=oldDocument;}};
}

test("status reports unsupported empty folders without counting excluded or nonempty folders",async()=>{
  const s=await setup();try{
    const Folder=globalThis.__jasyncTestFolder,File=globalThis.__jasyncTestFile;
    s.plugin.app.vault.getAllLoadedFiles=()=>[new Folder("/"),new Folder(""),new Folder("empty"),new Folder("parent",[new Folder("parent/empty")]),new Folder("parent/empty"),new Folder(".obsidian/private"),new File("note.md")];
    await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal?.lines[0],/2 carpeta\(s\) vacía\(s\) no se sincronizan/);
  }finally{s.restore();}
});

test("paused status retains the reason without revealing private error details",async()=>{
  const s=await setup();try{
    s.plugin.autoPaused=true;s.plugin.statusMessage="Conflicto requiere revisión";s.plugin.renderStatus();
    assert.equal(globalThis.__jasyncStatus,"Jasync: Pausado: Conflicto requiere revisión");
    s.plugin.statusMessage="Credencial requiere revisión";s.plugin.renderStatus();
    assert.equal(globalThis.__jasyncStatus,"Jasync: Pausado: Credencial requiere revisión");
  }finally{s.restore();}
});

test("detailed status reports whether automatic sync is paused",async()=>{
  const s=await setup();try{
    s.plugin.autoSync=true;s.plugin.autoPaused=true;s.plugin.statusMessage="Cambio de ruta remoto requiere revisión";
    await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal?.lines[0],/Automática pausada: Cambio de ruta remoto requiere revisión/);
    s.plugin.autoPaused=false;await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal?.lines[0],/Automática activada/);
    s.plugin.autoSync=false;await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal?.lines[0],/Automática desactivada/);
  }finally{s.restore();}
});

test("detailed status explains when automatic sync cannot start",async()=>{
  const s=await setup(),originalOnline=Object.getOwnPropertyDescriptor(navigator,"onLine");try{
    s.plugin.autoSync=true;s.plugin.autoPaused=false;
    s.session.isUnlocked=false;await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal.lines[0],/espera: clave bloqueada/);
    s.session.isUnlocked=true;document.visibilityState="hidden";await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal.lines[0],/no está en primer plano/);
    document.visibilityState="visible";Object.defineProperty(navigator,"onLine",{value:false,configurable:true});await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal.lines[0],/sin conexión detectada/);
    Object.defineProperty(navigator,"onLine",{value:true,configurable:true});s.plugin.lockedReviewRequired=true;await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal.lines[0],/cambios de ruta requieren revisión/i);
    s.plugin.lockedReviewRequired=false;s.plugin.observedMoves=[{type:"delete",path:"synthetic.md"}];await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal.lines[0],/1 cambio\(s\) de ruta pendiente/);
    assert.doesNotMatch(globalThis.__jasyncLastModal.lines[0],/synthetic.md/);
  }finally{if(originalOnline)Object.defineProperty(navigator,"onLine",originalOnline);else delete navigator.onLine;s.restore();}
});

test("status command keeps a safe error visible when local storage fails",async()=>{
  const s=await setup();try{
    s.plugin.showSyncStatus=async()=>{throw new Error("private journal contents");};
    globalThis.__jasyncLastModal=null;s.plugin.commands.get("show-sync-status").callback();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(globalThis.__jasyncLastModal.title,"Estado de Jasync");
    assert.match(globalThis.__jasyncLastModal.lines[0],/No se pudo leer el estado local/);
    assert.doesNotMatch(globalThis.__jasyncLastModal.lines[0],/private journal contents/);
  }finally{s.restore();}
});

test("origin diagnostic displays a local hint without contacting the server",async()=>{
  const s=await setup();try{
    window.location={origin:"null",protocol:"capacitor:",host:"localhost"};
    s.plugin.recoveryTransport=()=>{throw new Error("network should not be used");};
    s.plugin.commands.get("show-runtime-origin").callback();
    assert.equal(globalThis.__jasyncLastModal.title,"Diagnóstico de origen");
    assert.match(globalThis.__jasyncLastModal.lines[0],/puede ser distinta/);
    assert.equal(globalThis.__jasyncLastModal.lines[1],"Origen observado: capacitor://localhost");
  }finally{s.restore();}
});

test("key agreement diagnostic is local and does not claim rotation is enabled",async()=>{
  const s=await setup();try{
    s.plugin.recoveryTransport=()=>{throw new Error("network should not be used");};
    globalThis.__jasyncLastModal=null;s.plugin.commands.get("probe-key-agreement").callback();
    for(let i=0;i<100 && !globalThis.__jasyncLastModal;i++)await new Promise(resolve=>setTimeout(resolve,10));
    const modal=globalThis.__jasyncLastModal;assert.equal(modal.title,"Compatibilidad criptográfica experimental");
    assert.match(modal.lines[0],/ni activa la rotación/);assert.match(modal.lines[1],/X25519: comprobado/);assert.match(modal.lines[1],/ECDH P-256: comprobado/);
  }finally{s.restore();}
});

test("status displays the previous recorded cycle after reopening",async()=>{
  const s=await setup();try{
    const link=s.plugin.deviceLink,storage=new ObsidianJournalStorage(s.plugin.app.vault.adapter,".obsidian/plugins/jasync",`last-sync-${link.deviceId.replaceAll("-","")}`);
    await recordSyncTime(storage,link.vaultId,link.deviceId,1700000000000);
    await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal?.lines[0],/último registro/);
    const slot=[...s.files.keys()].find(path=>path.includes("last-sync-") && path.endsWith("-a.json"));s.files.set(slot,"invalid");
    await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal?.lines[0],/registro de hora no disponible/);
  }finally{s.restore();}
});

test("status reports staged download, snapshot and cancellation without exposing data",async()=>{
  const s=await setup();try{
    const suffix=s.plugin.deviceLink.deviceId.replaceAll("-",""),directory=".obsidian/plugins/jasync",storage=prefix=>new ObsidianJournalStorage(s.plugin.app.vault.adapter,directory,`${prefix}-${suffix}`);
    const operation={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
    const queue=await OperationJournal.load(storage("out"));await queue.enqueue(operation);await queue.beginCancellation(operation.operationId);
    const revision={cursor:"1",file_id:operation.fileId,operation_id:operation.operationId,device_id:s.plugin.deviceLink.deviceId,base_revision:"0",kind:"put",protocol_version:1,nonce:operation.nonce,ciphertext:operation.ciphertext};
    await (await DownloadJournal.load(storage("in"))).stage(revision);
    const snapshot=storage("snap");await snapshot.read();await snapshot.replace(JSON.stringify({version:1,cut:"1",after:"",inflight:revision,done:false,finished:false}));
    await s.plugin.showSyncStatus();const notice=globalThis.__jasyncLastModal?.lines[0];
    assert.match(notice,/1 operación\(es\) en cola/);assert.match(notice,/Cancelación requiere recuperación/);assert.match(notice,/Revisión remota preparada pendiente/);assert.match(notice,/Descarga inicial pendiente/);
    assert.doesNotMatch(notice,/AAAAAAAA|30000000/);
  }finally{s.restore();}
});

test("status does not show a previous device after the link changes during a read",async()=>{
  for(const marker of ["/out-","/in-","/snap-","/last-sync-"]){
    const s=await setup();try{
      let release,started;const entered=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
      const original=s.plugin.app.vault.adapter.exists;let paused=false;
      s.plugin.app.vault.adapter.exists=async path=>{if(!paused && path.includes(marker)){paused=true;started();await gate;}return original(path);};
      globalThis.__jasyncLastModal=null;const pending=s.plugin.showSyncStatus();await entered;
      s.plugin.deviceLink={...s.plugin.deviceLink,deviceId:"30000000-0000-4000-8000-000000000001"};release();
      await assert.rejects(pending,/Device changed/);assert.equal(globalThis.__jasyncLastModal,null);
    }finally{s.restore();}
  }
});

test("automatic sync does not start while hidden and resumes when visible",async()=>{
  const s=await setup();try{
    let callback=null,cycles=0,cleared=0;
    // Even an environment that reuses timer IDs cannot revive a stale callback.
    window.setTimeout=fn=>{callback=fn;return 42;};window.clearTimeout=()=>{cleared++;};
    s.plugin.loadObservedPaths=async()=>{};s.plugin.ensureNotifications=()=>{};
    s.plugin.syncTestVault=async()=>{cycles++;};s.plugin.autoSync=true;
    s.plugin.scheduleAutoSync();assert.ok(callback);const stale=callback;
    document.visibilityState="hidden";s.plugin.scheduleAutoSync();assert.equal(cleared,1);
    stale();await new Promise(resolve=>setImmediate(resolve));assert.equal(cycles,0);
    document.visibilityState="visible";s.plugin.scheduleAutoSync();assert.notEqual(callback,stale);
    stale();await new Promise(resolve=>setImmediate(resolve));assert.equal(cycles,0);
    callback();await new Promise(resolve=>setImmediate(resolve));assert.equal(cycles,1);
  }finally{s.restore();}
});

test("manual local failure pauses an already scheduled automatic cycle",async()=>{
  const s=await setup();try{
    let callback,cycles=0;window.setTimeout=fn=>{callback=fn;return 42;};window.clearTimeout=()=>{};
    if(s.plugin.observedLoad)await s.plugin.observedLoad;
    s.plugin.loadObservedPaths=async()=>{};s.plugin.ensureNotifications=()=>{};s.plugin.autoSync=true;s.plugin.scheduleAutoSync();assert.ok(callback);
    s.plugin.loadObservedPaths=async()=>{throw new Error("private local failure");};
    await assert.rejects(s.plugin.syncTestVault(),/private local failure/);
    assert.equal(s.plugin.autoPaused,true);assert.match(globalThis.__jasyncStatus,/Pausado: Requiere atención/);
    s.plugin.syncTestVault=async()=>{cycles++;};callback();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(cycles,0);
    await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal.lines[0],/Automática pausada: Requiere atención/);
    assert.doesNotMatch(globalThis.__jasyncLastModal.lines[0],/private local failure/);
  }finally{s.restore();}
});

test("recent edits defer the automatic cycle without reviving an old timer",async()=>{
  const s=await setup();try{
    const scheduled=[];let cleared=0,cycles=0;
    window.setTimeout=(fn,delay)=>{scheduled.push({fn,delay});return 42;};window.clearTimeout=()=>{cleared++;};
    s.plugin.loadObservedPaths=async()=>{};s.plugin.ensureNotifications=()=>{};
    s.plugin.syncTestVault=async()=>{cycles++;};s.plugin.autoSync=true;
    s.handlers.get("create")();assert.equal(scheduled.length,1);
    s.handlers.get("modify")();assert.equal(scheduled.length,2);assert.equal(cleared,1);
    scheduled[0].fn();await new Promise(resolve=>setImmediate(resolve));assert.equal(cycles,0);
    s.plugin.scheduleAutoSync();assert.equal(scheduled.length,2);
    scheduled[1].fn();await new Promise(resolve=>setImmediate(resolve));assert.equal(cycles,1);
  }finally{s.restore();}
});

test("reconnection replaces a retry delay without reviving its old timer",async()=>{
  const s=await setup();try{
    const scheduled=[];let cleared=0,cycles=0;
    window.setTimeout=(fn,delay)=>{scheduled.push({fn,delay});return 42;};window.clearTimeout=()=>{cleared++;};
    s.plugin.loadObservedPaths=async()=>{};s.plugin.ensureNotifications=()=>{};s.plugin.syncTestVault=async()=>{cycles++;};s.plugin.autoSync=true;
    s.plugin.scheduleAutoSync(15000);assert.equal(scheduled[0].delay,15000);
    globalThis.__jasyncDomEvents.get("online")();assert.equal(cleared,1);assert.equal(scheduled[1].delay,0);
    scheduled[0].fn();await new Promise(resolve=>setImmediate(resolve));assert.equal(cycles,0);
    scheduled[1].fn();await new Promise(resolve=>setImmediate(resolve));assert.equal(cycles,1);
    s.plugin.autoPaused=true;globalThis.__jasyncDomEvents.get("online")();assert.equal(scheduled.length,2);
  }finally{s.restore();}
});

test("offline indication does not prevent an automatic local staging cycle",async()=>{
  const s=await setup(),originalOnline=Object.getOwnPropertyDescriptor(navigator,"onLine");try{
    let callback,cycles=0;Object.defineProperty(navigator,"onLine",{value:false,configurable:true});
    window.setTimeout=fn=>{callback=fn;return 42;};s.plugin.loadObservedPaths=async()=>{};
    s.plugin.syncTestVault=async()=>{cycles++;};s.plugin.autoSync=true;s.plugin.scheduleAutoSync();
    assert.ok(callback);callback();await new Promise(resolve=>setImmediate(resolve));assert.equal(cycles,1);
  }finally{if(originalOnline)Object.defineProperty(navigator,"onLine",originalOnline);else delete navigator.onLine;s.restore();}
});

test("automatic sync setting survives a clean restart and waits for key unlock",async()=>{
  const s=await setup();try{
    s.session.isUnlocked=false;let disk=null,callback=null,cycles=0;
    s.plugin.loadData=async()=>disk;s.plugin.saveData=async value=>{disk=structuredClone(value);};
    await s.plugin.setAutoSync(true);assert.equal(disk.autoSync,true);
    const reopened=new Plugin(s.plugin.app);reopened.loadData=async()=>structuredClone(disk);await reopened.onload();
    reopened.keySession=s.session;reopened.loadObservedPaths=async()=>{};reopened.ensureNotifications=()=>{};reopened.syncTestVault=async()=>{cycles++;};
    window.setTimeout=fn=>{callback=fn;return 42;};
    assert.equal(reopened.autoSync,true);reopened.scheduleAutoSync();assert.equal(callback,null);
    s.session.isUnlocked=true;reopened.scheduleAutoSync();assert.ok(callback);callback();
    await new Promise(resolve=>setImmediate(resolve));assert.equal(cycles,1);
  }finally{s.restore();}
});

test("changing attachment settings preserves an unresolved automatic pause",async()=>{
  const s=await setup();try{
    if(s.plugin.observedLoad)await s.plugin.observedLoad;
    let disk=null,scheduled=0;
    s.plugin.loadData=async()=>disk;s.plugin.saveData=async value=>{disk=structuredClone(value);};
    s.plugin.loadObservedPaths=async()=>{};s.plugin.autoSync=true;s.plugin.autoPaused=true;s.plugin.statusMessage="Conflicto requiere revisión";
    window.setTimeout=()=>{scheduled++;return 42;};
    await s.plugin.setAttachmentsEnabled(true);
    assert.equal(disk.attachmentsEnabled,true);assert.equal(s.plugin.autoPaused,true);assert.equal(scheduled,0);
    await s.plugin.showSyncStatus();assert.match(globalThis.__jasyncLastModal.lines[0],/Automática pausada: Conflicto requiere revisión/);
    await s.plugin.setAttachmentsEnabled(false);assert.equal(s.plugin.autoPaused,true);assert.equal(scheduled,0);
  }finally{s.restore();}
});

test("device capability report distinguishes declarations and does not enable folders",async()=>{
  const s=await setup();try{
    const device=s.plugin.deviceLink.deviceId,other="30000000-0000-4000-8000-000000000001",third="40000000-0000-4000-8000-000000000001";
    s.plugin.recoveryTransport=()=>({deviceCapabilityInventory:async()=>[{deviceId:device,folderV4:false},{deviceId:other,folderV4:true},{deviceId:third,folderV4:null}]});
    assert.ok(s.plugin.commands.has("show-device-capabilities-experimental"));
    await s.plugin.showDeviceCapabilities();const modal=globalThis.__jasyncLastModal;
    assert.equal(modal.title,"Compatibilidad de carpetas");assert.match(modal.lines[0],/no las activa/);
    assert.match(modal.lines[1],/este dispositivo.*aún no admite/);assert.match(modal.lines[2],/declaró soporte/);assert.match(modal.lines[3],/sin declaración/);
  }finally{s.restore();}
});

test("local device identity is available while locked without contacting server or secrets",async()=>{
  const s=await setup();try{
    s.session.isUnlocked=false;s.plugin.recoveryTransport=()=>{throw new Error("network forbidden");};
    s.plugin.app.secretStorage.getSecret=()=>{throw new Error("secret access forbidden");};
    const link=s.plugin.deviceLink;globalThis.__jasyncLastModal=null;s.plugin.commands.get("show-local-device-identity").callback();
    const modal=globalThis.__jasyncLastModal;assert.equal(modal.title,"Identidad de este dispositivo");
    assert.match(modal.lines[0],/no confirma que siga autorizado/);assert.equal(modal.lines[1],`Bóveda: ${link.vaultId}`);assert.equal(modal.lines[2],`Este dispositivo: ${link.deviceId}`);
    assert.ok(!modal.lines.join(" ").includes(link.secretId));
    globalThis.__jasyncLastModal=null;s.plugin.settingsFault=true;s.plugin.commands.get("show-local-device-identity").callback();assert.equal(globalThis.__jasyncLastModal,null);
    assert.match(globalThis.__jasyncLastNotice,/configuración/);
  }finally{s.restore();}
});

test("unsafe saved server addresses are rejected without displaying their contents",async()=>{
  const s=await setup();try{
    const original=s.plugin.deviceLink;
    for(const address of ["https://synthetic-secret@example.test","http://example.test","https://example.test/?token=synthetic-secret","https://example.test/#synthetic-secret","https://EXAMPLE.test","not a URL"]){
      const plugin=new Plugin(s.plugin.app);plugin.loadData=async()=>({version:1,deviceLink:{...original,serverUrl:address},autoSync:true});
      await plugin.onload();assert.equal(plugin.linkCorrupt,true);assert.equal(plugin.deviceLink,null);
      globalThis.__jasyncLastModal=null;plugin.commands.get("show-local-device-identity").callback();assert.equal(globalThis.__jasyncLastModal,null);
      assert.doesNotMatch(globalThis.__jasyncLastNotice,/synthetic-secret/);
    }
    for(const address of ["https://example.test","http://127.0.0.1:8787"]){
      const plugin=new Plugin(s.plugin.app);plugin.loadData=async()=>({version:1,deviceLink:{...original,serverUrl:address}});await plugin.onload();assert.equal(plugin.linkCorrupt,false);assert.equal(plugin.deviceLink.serverUrl,address);
    }
  }finally{s.restore();}
});

test("device capability report is not shown after the linked device changes",async()=>{
  const s=await setup();try{
    let release;const result=new Promise(resolve=>{release=resolve;});s.plugin.recoveryTransport=()=>({deviceCapabilityInventory:()=>result});
    globalThis.__jasyncLastModal=null;const pending=s.plugin.showDeviceCapabilities();s.plugin.deviceLink={...s.plugin.deviceLink,deviceId:"30000000-0000-4000-8000-000000000001"};release([]);
    await assert.rejects(pending,/Device changed/);assert.equal(globalThis.__jasyncLastModal,null);
  }finally{s.restore();}
});
test("concurrent settings updates serialize complete records without losing either choice",async()=>{
  const s=await setup();try{
    s.session.isUnlocked=false;
    let release,started;const entered=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
    const saved=[];let disk=null;s.plugin.saveData=async value=>{saved.push(structuredClone(value));if(saved.length===1){started();await gate;}disk=structuredClone(value);};s.plugin.loadData=async()=>disk;
    const auto=s.plugin.setAutoSync(true);await entered;
    const attachments=s.plugin.setAttachmentsEnabled(true);
    assert.equal(saved.length,1);release();await Promise.all([auto,attachments]);
    assert.equal(saved.length,2);assert.equal(saved[1].autoSync,true);assert.equal(saved[1].attachmentsEnabled,true);
    assert.equal(s.plugin.autoSync,true);assert.equal(s.plugin.attachmentsEnabled,true);
  }finally{s.restore();}
});
test("an interrupted settings save survives restart and needs explicit review",async()=>{
  const s=await setup();try{
    const link=structuredClone(s.plugin.deviceLink);let disk={version:1,deviceLink:link,autoSync:false,attachmentsEnabled:false};
    s.plugin.loadData=async()=>structuredClone(disk);
    s.plugin.saveData=async value=>{disk=structuredClone(value);throw new Error("lost acknowledgement");};
    await assert.rejects(s.plugin.setAutoSync(true),/lost acknowledgement/);
    const reopened=new Plugin(s.plugin.app);reopened.loadData=async()=>structuredClone(disk);await reopened.onload();
    assert.equal(reopened.settingsReviewRequired,true);assert.equal(reopened.autoSync,true);assert.equal(reopened.autoPaused,true);
    await assert.rejects(reopened.syncTestVault(),/configuración requiere revisión/);
    await reopened.confirmSettingsReview();assert.equal(reopened.settingsReviewRequired,false);assert.equal(reopened.autoPaused,true);
    const again=new Plugin(s.plugin.app);again.loadData=async()=>structuredClone(disk);await again.onload();assert.equal(again.settingsReviewRequired,false);
  }finally{s.restore();}
});
test("a changed settings record cannot be accepted by a stale review",async()=>{
  const s=await setup();try{
    const link=structuredClone(s.plugin.deviceLink);let disk={version:1,deviceLink:link,autoSync:false,attachmentsEnabled:false};
    s.plugin.loadData=async()=>structuredClone(disk);s.plugin.saveData=async value=>{disk=structuredClone(value);throw new Error("lost acknowledgement");};
    await assert.rejects(s.plugin.setAutoSync(true));
    await assert.rejects(s.plugin.confirmSettingsReview(),/changed during review/);
    assert.equal(s.plugin.settingsReviewRequired,true);
  }finally{s.restore();}
});
test("a failed intent write never changes settings, and a damaged guard blocks restart",async()=>{
  const s=await setup();try{
    let writes=0;s.plugin.saveData=async()=>{writes++;};s.failWrites(true);
    await assert.rejects(s.plugin.setAutoSync(true),/disk full/);assert.equal(writes,0);
    s.failWrites(false);s.files.set(".obsidian/plugins/jasync/settings-guard-a.json","broken");
    const reopened=new Plugin(s.plugin.app);await reopened.onload();
    assert.equal(reopened.settingsReviewRequired,true);
    await assert.rejects(reopened.confirmSettingsReview(),/damaged/);
    await assert.rejects(reopened.syntheticProbe(),/configuración requiere revisión/);
  }finally{s.restore();}
});
test("a successful save with mismatching readback remains pending across restart",async()=>{
  const s=await setup();try{
    const disk={version:1,deviceLink:structuredClone(s.plugin.deviceLink),autoSync:false,attachmentsEnabled:false};
    s.plugin.loadData=async()=>structuredClone(disk);s.plugin.saveData=async()=>{};
    await assert.rejects(s.plugin.setAutoSync(true),/readback differs/);
    const reopened=new Plugin(s.plugin.app);reopened.loadData=async()=>structuredClone(disk);await reopened.onload();
    assert.equal(reopened.settingsReviewRequired,true);assert.equal(reopened.autoSync,false);
    await reopened.confirmSettingsReview();assert.equal(reopened.settingsReviewRequired,false);
  }finally{s.restore();}
});
test("an ambiguous settings write pauses synchronization and rejects later writes",async()=>{
  const s=await setup();try{
    let writes=0;s.plugin.saveData=async()=>{writes++;throw new Error("response lost after write");};
    const options=s.plugin.syncOptions();assert.equal(options.isActive(),true);
    await assert.rejects(s.plugin.setAutoSync(true),/response lost/);
    assert.equal(options.isActive(),false);assert.equal(s.plugin.autoPaused,true);
    await assert.rejects(s.plugin.setAttachmentsEnabled(true),/configuración requiere revisión/);
    await assert.rejects(s.plugin.syncTestVault(),/configuración requiere revisión/);
    assert.equal(writes,1);
  }finally{s.restore();}
});
test("preserved operation inventory shows identifiers without claiming authentication",async()=>{
  const s=await setup();try{
    const device=s.plugin.deviceLink.deviceId.replaceAll("-",""),id="30000000-0000-4000-8000-000000000001";
    const directory=".obsidian/plugins/jasync",path=`${directory}/keep-${device}-${id.replaceAll("-","")}-a.json`;
    s.plugin.app.vault.adapter.list=async()=>({files:[path],folders:[]});
    assert.ok(s.plugin.commands.has("list-preserved-operations-experimental"));await s.plugin.showPreservedOperations();
    const modal=globalThis.__jasyncLastModal;assert.equal(modal.title,"Operaciones conservadas");assert.match(modal.lines[0],/se autentican al preparar/);assert.match(modal.lines[1],new RegExp(id));assert.match(modal.lines[1],/1 ranura/);
  }finally{s.restore();}
});

test("Obsidian rename capture persists encrypted event and reloads it after locking",async()=>{
  const s=await setup();try{
    s.handlers.get("rename")(new globalThis.__jasyncTestFile("after.md"),"before.md");await s.plugin.observedWrites;
    assert.equal((await s.plugin.observedWorker.snapshot()).events.length,1);
    for(const value of s.files.values())assert.ok(!value.includes("before.md"));
    s.plugin.lockKeySession();assert.equal(s.session.isUnlocked,false);assert.equal(s.plugin.observedMoves.length,0);
    s.session.isUnlocked=true;await s.plugin.loadObservedPaths();
    assert.deepEqual(s.plugin.observedMoves.map(({type,from,to})=>({type,from,to})),[{type:"move",from:"before.md",to:"after.md"}]);
  }finally{s.restore();}
});

test("captured untracked move is removed only after the worker verifies it",async()=>{
  const s=await setup();try{
    s.handlers.get("rename")(new globalThis.__jasyncTestFile("after.md"),"before.md");await s.plugin.observedWrites;
    await new Promise(resolve=>setImmediate(resolve));s.runTimer();
    for(let i=0;i<100 && s.plugin.syncRunning;i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(s.plugin.syncRunning,false);assert.equal(s.plugin.observedMoves.length,0);
    assert.equal((await s.plugin.observedWorker.snapshot()).events.length,0);
  }finally{s.restore();}
});

test("failed capture stays visible and blocks synchronization and locking",async()=>{
  const s=await setup();try{
    s.failWrites(true);s.handlers.get("delete")(new globalThis.__jasyncTestFile("lost.md"));
    await assert.rejects(s.plugin.observedWrites,/recovery marker could not be saved/);assert.equal(s.plugin.observedFault,true);
    assert.equal(s.plugin.observedMoves[0].path,"lost.md");assert.throws(()=>s.plugin.lockKeySession(),/pendientes/);
    await assert.rejects(s.plugin.syncTestVault(),/Ya hay una prueba en curso/);
  }finally{s.restore();}
});

test("failed event capture persists a path-free review marker across reopening",async()=>{
  const s=await setup();try{
    const adapter=s.plugin.app.vault.adapter,write=adapter.write;
    adapter.write=async(path,value)=>{if(path.includes("/observed-"))throw new Error("synthetic journal failure");return write(path,value);};
    s.handlers.get("delete")(new globalThis.__jasyncTestFile("synthetic-lost.md"));
    await assert.rejects(s.plugin.observedWrites,/synthetic journal failure/);
    assert.equal((await s.plugin.getLockedPathGuard().snapshot()).dirty,true);
    for(const value of s.files.values())assert.ok(!value.includes("synthetic-lost.md"));
    adapter.write=write;const reopened=new Plugin(s.plugin.app);await reopened.onload();
    reopened.keySession=s.session;reopened.deviceLink=s.plugin.deviceLink;
    await reopened.loadObservedPaths();
    assert.equal(reopened.lockedReviewRequired,true);assert.equal(reopened.autoPaused,true);
    assert.equal(reopened.statusMessage,"Cambios de ruta requieren revisión");
    assert.equal((await reopened.getLockedPathGuard().snapshot()).dirty,true);
    await assert.rejects(reopened.syncTestVault(),/Cambios de ruta requieren revisión/);
  }finally{s.restore();}
});

test("unwritten observed paths are protected and manual mutation waits for capture",async()=>{
  const s=await setup();try{
    const release=s.holdWrites();s.handlers.get("rename")(new globalThis.__jasyncTestFile("after.md"),"before.md");
    assert.equal(s.plugin.isSyncRunning,true);
    assert.deepEqual(s.plugin.syncOptions().deferredPaths,[{from:"before.md",to:"after.md",folder:false}]);
    await assert.rejects(s.plugin.resolveTestConflict(),/Ya hay una prueba en curso/);
    release();await s.plugin.observedWrites;
    assert.equal(s.plugin.isSyncRunning,false);assert.equal((await s.plugin.observedWorker.snapshot()).events.length,1);
  }finally{s.restore();}
});

test("events captured while reopening follow recovered events and invalidate older sync sessions",async()=>{
  const s=await setup();try{
    s.handlers.get("rename")(new globalThis.__jasyncTestFile("after.md"),"before.md");await s.plugin.observedWrites;
    s.plugin.lockKeySession();s.session.isUnlocked=true;
    const oldOptions=s.plugin.syncOptions();assert.equal(oldOptions.isActive(),true);
    s.handlers.get("delete")(new globalThis.__jasyncTestFile("other.md"));assert.equal(oldOptions.isActive(),false);
    await s.plugin.observedWrites;
    assert.deepEqual(s.plugin.observedMoves.map(event=>event.type),["move","delete"]);
    assert.deepEqual((await s.plugin.observedWorker.snapshot()).events.map(item=>item.event.type),["move","delete"]);
  }finally{s.restore();}
});

test("locked rename persists a nameless guard and blocks synchronization after unlocking",async()=>{
  const s=await setup();try{
    s.plugin.lockKeySession();s.handlers.get("rename")(new globalThis.__jasyncTestFile("private-new.md"),"private-old.md");
    await s.plugin.lockedWrites;assert.equal((await s.plugin.getLockedPathGuard().snapshot()).dirty,true);
    for(const value of s.files.values()){assert.ok(!value.includes("private-old.md"));assert.ok(!value.includes("private-new.md"));}
    s.session.isUnlocked=true;await assert.rejects(s.plugin.syncTestVault(),/Cambios de ruta requieren revisión/);
  }finally{s.restore();}
});

test("unreviewed locked changes prevent processing recovered events",async()=>{
  const s=await setup();try{
    s.handlers.get("rename")(new globalThis.__jasyncTestFile("after.md"),"before.md");await s.plugin.observedWrites;
    s.plugin.lockKeySession();s.handlers.get("delete")(new globalThis.__jasyncTestFile("other.md"));await s.plugin.lockedWrites;
    s.session.isUnlocked=true;await s.plugin.loadObservedPaths();assert.equal(s.plugin.lockedReviewRequired,true);
    s.runTimer();assert.equal((await s.plugin.observedWorker.snapshot()).events.length,1);
    const guard=s.plugin.getLockedPathGuard(),state=await guard.snapshot();
    await s.plugin.acknowledgeLockedPathReview(guard,state.generation,s.plugin.observedGeneration);
    assert.equal(s.plugin.lockedReviewRequired,false);assert.equal((await guard.snapshot()).dirty,false);
  }finally{s.restore();}
});

test("events before vault readiness mark review without retaining the path",async()=>{
  const s=await setup();try{
    s.plugin.layoutReady=false;s.handlers.get("delete")(new globalThis.__jasyncTestFile("early-private.md"));await s.plugin.lockedWrites;
    assert.equal((await s.plugin.getLockedPathGuard().snapshot()).dirty,true);
    for(const value of s.files.values())assert.ok(!value.includes("early-private.md"));
  }finally{s.restore();}
});

test("a new event during acknowledgement re-dirties the marker",async()=>{
  const s=await setup();try{
    s.plugin.lockKeySession();s.handlers.get("delete")(new globalThis.__jasyncTestFile("old.md"));await s.plugin.lockedWrites;
    s.session.isUnlocked=true;await s.plugin.loadObservedPaths();const guard=s.plugin.getLockedPathGuard(),state=await guard.snapshot();
    const release=s.holdWrites(),ack=s.plugin.acknowledgeLockedPathReview(guard,state.generation,s.plugin.observedGeneration);
    await release.entered;s.handlers.get("rename")(new globalThis.__jasyncTestFile("new.md"),"old.md");release();
    await assert.rejects(ack,/más cambios/);await s.plugin.lockedWrites;await s.plugin.observedWrites;
    assert.equal((await guard.snapshot()).dirty,true);assert.equal(s.plugin.lockedReviewRequired,true);
    assert.equal((await s.plugin.observedWorker.snapshot()).events.length,1);
  }finally{s.restore();}
});

test("locked path acknowledgement excludes sync, key locking and another acknowledgement",async()=>{
  const s=await setup();try{
    s.plugin.lockKeySession();s.handlers.get("delete")(new globalThis.__jasyncTestFile("old.md"));await s.plugin.lockedWrites;
    s.session.isUnlocked=true;await s.plugin.loadObservedPaths();const guard=s.plugin.getLockedPathGuard(),state=await guard.snapshot();
    const release=s.holdWrites(),ack=s.plugin.acknowledgeLockedPathReview(guard,state.generation,s.plugin.observedGeneration);
    await release.entered;
    assert.equal(s.plugin.isSyncRunning,true);
    await assert.rejects(s.plugin.syncTestVault(),/Ya hay una prueba en curso/);
    assert.throws(()=>s.plugin.lockKeySession(),/pendientes/);
    await assert.rejects(s.plugin.acknowledgeLockedPathReview(guard,state.generation,s.plugin.observedGeneration),/operación en curso/);
    release();await ack;assert.equal(s.plugin.isSyncRunning,false);assert.equal((await guard.snapshot()).dirty,false);
  }finally{s.restore();}
});

test("locked path acknowledgement cannot start during sync or a probe",async()=>{
  const s=await setup();try{
    s.plugin.lockKeySession();s.handlers.get("delete")(new globalThis.__jasyncTestFile("old.md"));await s.plugin.lockedWrites;
    s.session.isUnlocked=true;await s.plugin.loadObservedPaths();const guard=s.plugin.getLockedPathGuard(),state=await guard.snapshot();
    for(const field of ["syncRunning","probeRunning"]){
      s.plugin[field]=true;
      await assert.rejects(s.plugin.acknowledgeLockedPathReview(guard,state.generation,s.plugin.observedGeneration),/operación en curso/);
      s.plugin[field]=false;assert.equal((await guard.snapshot()).dirty,true);
    }
  }finally{s.restore();}
});
test("a running synthetic probe prevents locking its key session",async()=>{
  const s=await setup();try{
    s.plugin.probeRunning=true;assert.throws(()=>s.plugin.lockKeySession(),/operación/);assert.equal(s.session.isUnlocked,true);
    s.plugin.probeRunning=false;s.plugin.lockKeySession();assert.equal(s.session.isUnlocked,false);
  }finally{s.restore();}
});
