import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const stub=`
globalThis.__pairButtons=[];globalThis.__pairModals=[];globalThis.__pairNotices=[];globalThis.__pairProgress=[];
export class PluginSettingTab {constructor(app){this.app=app;this.containerEl={empty(){},createEl(){return {setText(text){globalThis.__pairProgress.push(text);}}}};}}
export class Setting {
 constructor(){} setName(){return this;} setDesc(){return this;} setHeading(){return this;}
 addText(fn){const input={inputEl:{},setValue(){return this;},setPlaceholder(){return this;},onChange(){return this;}};fn(input);return this;}
 addButton(fn){const b={label:"",callback:null,setButtonText(s){this.label=s;return this;},setDisabled(){return this;},setCta(){return this;},onClick(f){this.callback=f;return this;}};fn(b);globalThis.__pairButtons.push(b);return this;}
}
export class Modal {constructor(){this.titleEl={setText(){}};this.contentEl={createEl(){}};} open(){globalThis.__pairModals.push(this);} close(){}}
export class Notice {constructor(text){globalThis.__pairNotices.push(text);}}
export class App {}
`;
const result=await build({stdin:{contents:'export {PairingSettings,pairingFailureMessage} from "./src/pairing-settings.ts"; export {TransportError} from "./src/transport.ts";',resolveDir:new URL("..",import.meta.url).pathname,loader:"ts"},bundle:true,write:false,platform:"node",format:"cjs",plugins:[{name:"mock-obsidian",setup(builder){builder.onResolve({filter:/^obsidian$/},()=>({path:"mock",namespace:"mock"}));builder.onLoad({filter:/.*/,namespace:"mock"},()=>({contents:stub,loader:"js"}));}}]});
const moduleObject={exports:{}};new Function("module","exports",result.outputFiles[0].text)(moduleObject,moduleObject.exports);
const {PairingSettings,pairingFailureMessage,TransportError}=moduleObject.exports;

test("recovery setup displays derivation progress",async()=>{
  globalThis.__pairButtons=[];globalThis.__pairProgress=[];
  const session={isUnlocked:false,pendingCode:null,prepare:async(_vault,progress)=>{progress(42);session.pendingCode="synthetic";}};
  const plugin={keySession:session,deviceLink:{vaultId:"synthetic"},linkCorrupt:false,pendingPairing:()=>null},settings=new PairingSettings({},plugin);
  settings.display();globalThis.__pairButtons.find(button=>button.label==="Preparar").callback();
  await new Promise(resolve=>setImmediate(resolve));assert.ok(globalThis.__pairProgress.includes("Derivando clave: 42 %"));
});

test("cancelling key preparation warns after a possible publication and waits for active requests",()=>{
  globalThis.__pairButtons=[];globalThis.__pairModals=[];globalThis.__pairNotices=[];
  let locks=0;const session={isUnlocked:false,pendingCode:"synthetic-code",isBusy:true,pendingMayBePublished:true,lock(){locks++;}};
  const plugin={keySession:session,deviceLink:{vaultId:"synthetic"},linkCorrupt:false,pendingPairing:()=>null},settings=new PairingSettings({},plugin);
  settings.display();const cancel=globalThis.__pairButtons.find(button=>button.label==="Cancelar preparación");assert.ok(cancel);
  cancel.callback();assert.equal(locks,0);assert.match(globalThis.__pairNotices.at(-1),/espera/i);assert.equal(globalThis.__pairModals.length,0);
  session.isBusy=false;cancel.callback();assert.equal(locks,0);assert.equal(globalThis.__pairModals.length,1);
  const confirm=globalThis.__pairButtons.find(button=>button.label==="Conservo el código");assert.ok(confirm);
  session.isBusy=true;confirm.callback();assert.equal(locks,0);
  session.isBusy=false;confirm.callback();assert.equal(locks,1);
});
test("pending pairing exposes its context and can be explicitly completed",async()=>{
  globalThis.__pairButtons=[];globalThis.__pairModals=[];globalThis.__pairNotices=[];
  const pending={serverUrl:"https://example.test",vaultId:"synthetic-vault",deviceId:"synthetic-device",secretId:"synthetic-secret"};let recovered=null;
  const plugin={deviceLink:null,linkCorrupt:false,pendingPairing:()=>recovered?null:pending,recoverPendingPairing:async value=>{recovered=value;plugin.deviceLink={vaultId:value.vaultId};return true;},keySession:{isUnlocked:false,pendingCode:null}};
  const settings=new PairingSettings({},plugin);settings.display();
  const button=globalThis.__pairButtons.find(item=>item.label==="Finalizar vinculación");assert.ok(button);button.callback();
  await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(recovered,pending);assert.match(globalThis.__pairNotices.at(-1),/vinculación recuperada/);
});
test("uncertain pairing is retried before destination can be finalized",async()=>{
  globalThis.__pairButtons=[];globalThis.__pairModals=[];globalThis.__pairNotices=[];
  let pending={serverUrl:"https://example.test",vaultId:null,deviceId:"synthetic-device",secretId:"synthetic-secret"};
  const plugin={deviceLink:null,linkCorrupt:false,pendingPairing:()=>pending,recoverPendingPairing:async()=>{pending={...pending,vaultId:"synthetic-vault"};return false;}};
  const settings=new PairingSettings({},plugin);settings.display();
  const retry=globalThis.__pairButtons.find(item=>item.label==="Reintentar vinculación");assert.ok(retry);retry.callback();
  await new Promise(resolve=>setImmediate(resolve));assert.match(globalThis.__pairNotices.at(-1),/revisa el destino/i);
  assert.ok(globalThis.__pairButtons.find(item=>item.label==="Finalizar vinculación"));
});
test("cancelling a pending pairing requires explicit confirmation",async()=>{
  globalThis.__pairButtons=[];globalThis.__pairModals=[];globalThis.__pairNotices=[];
  let cancelled=false;const pending={serverUrl:"https://example.test",vaultId:null,deviceId:"synthetic-device",secretId:"synthetic-secret"};
  const plugin={deviceLink:null,linkCorrupt:false,pendingPairing:()=>cancelled?null:pending,cancelPendingPairing:async value=>{assert.deepEqual(value,pending);cancelled=true;}};
  const settings=new PairingSettings({},plugin);settings.display();
  globalThis.__pairButtons.find(item=>item.label==="Cancelar vinculación").callback();assert.equal(cancelled,false);assert.equal(globalThis.__pairModals.length,1);
  globalThis.__pairButtons.find(item=>item.label==="Confirmar cancelación").callback();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(cancelled,true);assert.match(globalThis.__pairNotices.at(-1),/vinculación cancelada/i);
});
test("settings review precedes pending pairing recovery and leaves the pending record intact",async()=>{
  globalThis.__pairButtons=[];globalThis.__pairNotices=[];
  const pending={serverUrl:"https://example.test",vaultId:null,deviceId:"synthetic-device"};let reviews=0;
  const plugin={settingsReviewRequired:true,deviceLink:null,linkCorrupt:false,pendingPairing:()=>pending,confirmSettingsReview:async()=>{reviews++;plugin.settingsReviewRequired=false;}};
  const settings=new PairingSettings({},plugin);settings.display();
  assert.ok(!globalThis.__pairButtons.some(button=>button.label==="Reintentar vinculación"));
  globalThis.__pairButtons.find(button=>button.label==="Confirmar revisión de configuración").callback();
  await new Promise(resolve=>setImmediate(resolve));assert.equal(reviews,1);assert.equal(plugin.pendingPairing(),pending);
  assert.ok(globalThis.__pairButtons.some(button=>button.label==="Reintentar vinculación"));
});

test("pairing failure suggests connection checks without exposing error details",async()=>{
  globalThis.__pairButtons=[];globalThis.__pairNotices=[];
  const plugin={settingsReviewRequired:false,deviceLink:null,linkCorrupt:false,pendingPairing:()=>null,linkDevice:async()=>{throw new Error("synthetic secret detail");}};
  const settings=new PairingSettings({},plugin);settings.display();
  globalThis.__pairButtons.find(item=>item.label==="Vincular dispositivo de prueba").callback();await new Promise(resolve=>setImmediate(resolve));
  const notice=globalThis.__pairNotices.at(-1);assert.match(notice,/conexión, el certificado y el origen/);assert.match(notice,/vinculación pendiente/);assert.doesNotMatch(notice,/synthetic secret detail/);
});
test("rate limited pairing shows the wait and preserves the pending attempt",async()=>{
  globalThis.__pairButtons=[];globalThis.__pairNotices=[];
  const pending={serverUrl:"https://example.test",vaultId:null,deviceId:"synthetic-device",secretId:"synthetic-secret"};
  const plugin={deviceLink:null,linkCorrupt:false,pendingPairing:()=>pending,recoverPendingPairing:async()=>{throw new TransportError(429,60);}};
  new PairingSettings({},plugin).display();globalThis.__pairButtons.find(item=>item.label==="Reintentar vinculación").callback();await new Promise(resolve=>setImmediate(resolve));
  assert.match(globalThis.__pairNotices.at(-1),/60 segundos/);assert.match(globalThis.__pairNotices.at(-1),/conserva el intento/i);assert.equal(plugin.pendingPairing(),pending);
  assert.match(pairingFailureMessage(new TransportError(429,3601),"fallback"),/Espera antes de reintentar/);
  assert.equal(pairingFailureMessage(new Error("synthetic secret"),"fallback"),"fallback");
});
