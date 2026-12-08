import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const stub=`
globalThis.__pairButtons=[];globalThis.__pairModals=[];globalThis.__pairNotices=[];
export class PluginSettingTab {constructor(app){this.app=app;this.containerEl={empty(){},createEl(){}};}}
export class Setting {
 constructor(){} setName(){return this;} setDesc(){return this;} setHeading(){return this;}
 addText(fn){const input={inputEl:{},setValue(){return this;},onChange(){return this;}};fn(input);return this;}
 addButton(fn){const b={label:"",callback:null,setButtonText(s){this.label=s;return this;},setDisabled(){return this;},setCta(){return this;},onClick(f){this.callback=f;return this;}};fn(b);globalThis.__pairButtons.push(b);return this;}
}
export class Modal {constructor(){this.titleEl={setText(){}};this.contentEl={createEl(){}};} open(){globalThis.__pairModals.push(this);} close(){}}
export class Notice {constructor(text){globalThis.__pairNotices.push(text);}}
export class App {}
`;
const result=await build({entryPoints:[new URL("../src/pairing-settings.ts",import.meta.url).pathname],bundle:true,write:false,platform:"node",format:"cjs",plugins:[{name:"mock-obsidian",setup(builder){builder.onResolve({filter:/^obsidian$/},()=>({path:"mock",namespace:"mock"}));builder.onLoad({filter:/.*/,namespace:"mock"},()=>({contents:stub,loader:"js"}));}}]});
const moduleObject={exports:{}};new Function("module","exports",result.outputFiles[0].text)(moduleObject,moduleObject.exports);
const {PairingSettings}=moduleObject.exports;

test("cancelling key preparation warns after a possible publication and waits for active requests",()=>{
  globalThis.__pairButtons=[];globalThis.__pairModals=[];globalThis.__pairNotices=[];
  let locks=0;const session={isUnlocked:false,pendingCode:"synthetic-code",isBusy:true,pendingMayBePublished:true,lock(){locks++;}};
  const plugin={keySession:session,deviceLink:{vaultId:"synthetic"},linkCorrupt:false},settings=new PairingSettings({},plugin);
  settings.display();const cancel=globalThis.__pairButtons.find(button=>button.label==="Cancelar preparación");assert.ok(cancel);
  cancel.callback();assert.equal(locks,0);assert.match(globalThis.__pairNotices.at(-1),/espera/i);assert.equal(globalThis.__pairModals.length,0);
  session.isBusy=false;cancel.callback();assert.equal(locks,0);assert.equal(globalThis.__pairModals.length,1);
  const confirm=globalThis.__pairButtons.find(button=>button.label==="Conservo el código");assert.ok(confirm);
  session.isBusy=true;confirm.callback();assert.equal(locks,0);
  session.isBusy=false;confirm.callback();assert.equal(locks,1);
});
