import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const obsidian=`
globalThis.__uiButtons=[];globalThis.__uiTexts=[];globalThis.__uiInputs=[];globalThis.__uiNotices=[];
class Element {setText(value){this.text=value;globalThis.__uiTexts.push(value);} createEl(_tag,attrs){const item=new Element();if(attrs?.text)item.setText(attrs.text);return item;} createDiv(){return new Element();} empty(){}}
export class Plugin {constructor(app){this.app=app;this.commands=[];} addStatusBarItem(){return new Element();} async loadData(){return null;} addSettingTab(){} addCommand(command){this.commands.push(command);} registerEvent(){} registerDomEvent(){} registerInterval(){}}
export class PluginSettingTab {constructor(app){this.app=app;this.containerEl=new Element();}}
export class Setting {constructor(){} setName(){return this;} setDesc(){return this;} setHeading(){return this;} addText(fn){const input={onChange(callback){globalThis.__uiInputs.push(callback);return this;},setValue(){return this;},setPlaceholder(){return this;},inputEl:{}};fn(input);return this;} addButton(fn){const button={label:"",disabled:false,setButtonText(value){this.label=value;return this;},setDisabled(value){this.disabled=value;return this;},setCta(){return this;},onClick(callback){this.callback=callback;return this;}};fn(button);globalThis.__uiButtons.push(button);return this;}}
export class Modal {constructor(){this.titleEl=new Element();this.contentEl=new Element();}open(){}close(){}}
export class Notice {constructor(message){globalThis.__uiNotices.push(message);}}
export class TFile {} export class TFolder {} export class App {}
`;
const fakeResolve=`export async function resolveInitialCollision(options,path){return globalThis.__uiResolve(options,path);}`;
const fakePath=`export async function enqueueExplicitPathChange(options,change){return globalThis.__uiMove(options,change);} export async function recordObservedDelete(){} export async function recordObservedFolderChange(){} export async function recordObservedMove(){}`;
const result=await build({entryPoints:[new URL("../src/main.ts",import.meta.url).pathname],bundle:true,write:false,platform:"node",format:"cjs",plugins:[{name:"ui-fixture",setup(builder){
  builder.onResolve({filter:/^obsidian$/},()=>({path:"obsidian",namespace:"fixture"}));
  builder.onResolve({filter:/^\.\/initial-collision-resolve$/},()=>({path:"resolve",namespace:"fixture"}));
  builder.onResolve({filter:/^\.\/local-path-operation$/},()=>({path:"path",namespace:"fixture"}));
  builder.onLoad({filter:/.*/,namespace:"fixture"},args=>({contents:args.path==="obsidian"?obsidian:args.path==="resolve"?fakeResolve:fakePath,loader:"js"}));
}}]});
const mod={exports:{}};new Function("module","exports",result.outputFiles[0].text)(mod,mod.exports);
const Plugin=mod.exports.default;
const tick=()=>new Promise(resolve=>setImmediate(resolve));

async function fixture(){
  globalThis.__uiButtons=[];globalThis.__uiTexts=[];globalThis.__uiInputs=[];globalThis.__uiNotices=[];
  globalThis.window={setInterval:()=>1};globalThis.document={visibilityState:"visible"};
  const app={workspace:{onLayoutReady(){}},vault:{configDir:".obsidian",adapter:{exists:async()=>false},on(){}},secretStorage:{}};
  const plugin=new Plugin(app);await plugin.onload();plugin.layoutReady=true;
  plugin.deviceLink={vaultId:"synthetic"};let active=true;plugin.keySession={isUnlocked:true,activeFor:()=>()=>active};plugin.syncOptions=()=>({synthetic:true});
  plugin.commands.find(command=>command.id==="review-initial-collision-experimental").callback();
  globalThis.__uiInputs[0]("same.md");
  return {plugin,setActive:value=>{active=value;}};
}

test("collision review registers the approved committed copy and rejects stale sessions",async()=>{
  const f=await fixture(),moves=[];globalThis.__uiResolve=async(_options,path)=>{assert.equal(path,"same.md");return {copy:"saved.md",outcome:"committed"};};
  globalThis.__uiMove=async(_options,change)=>{moves.push(change);};
  globalThis.__uiButtons.find(item=>item.label==="Confirmar resolución").callback();await tick();
  const move=globalThis.__uiButtons.find(item=>item.label==="Registrar movimiento a la copia");assert.ok(move);
  f.setActive(false);move.callback();assert.equal(moves.length,0);assert.match(globalThis.__uiNotices.at(-1),/sesión/);
  await fixture();globalThis.__uiButtons.find(item=>item.label==="Confirmar resolución").callback();await tick();
  globalThis.__uiButtons.find(item=>item.label==="Registrar movimiento a la copia").callback();await tick();assert.deepEqual(moves,[{type:"move",from:"same.md",to:"saved.md"}]);
  assert.match(globalThis.__uiTexts.at(-1),/Movimiento a saved.md registrado/);
});

test("uncertain move failure leaves the action available and reports possible queued state",async()=>{
  const {plugin}=await fixture();globalThis.__uiResolve=async()=>({copy:"saved.md",outcome:"committed"});
  globalThis.__uiButtons.find(item=>item.label==="Confirmar resolución").callback();await tick();
  const move=globalThis.__uiButtons.find(item=>item.label==="Registrar movimiento a la copia");
  plugin.syncOptions=()=>{throw new Error("synthetic storage failure");};move.callback();await tick();
  assert.equal(move.disabled,false);assert.equal(plugin.syncRunning,false);assert.match(globalThis.__uiTexts.at(-1),/podría estar en cola/);
});

test("a synchronous setup failure releases the review controls and busy state",async()=>{
  const {plugin}=await fixture();plugin.syncOptions=()=>{throw new Error("synthetic setup failure");};
  const prepare=globalThis.__uiButtons.find(item=>item.label==="Preparar copias");
  assert.doesNotThrow(()=>prepare.callback());await tick();
  assert.equal(prepare.disabled,false);assert.equal(plugin.syncRunning,false);assert.match(globalThis.__uiTexts.at(-1),/synthetic setup failure/);
  const snapshot=plugin.commands.find(command=>command.id==="review-initial-experimental");
  assert.ok(snapshot);assert.doesNotThrow(()=>snapshot.callback());await tick();
  assert.equal(plugin.syncRunning,false);assert.match(globalThis.__uiNotices.at(-1),/synthetic setup failure/);
});

test("notification diagnostic reports authenticated readiness without exposing tickets",async()=>{
  const {plugin}=await fixture(),original=globalThis.WebSocket,sockets=[];
  try{
    globalThis.WebSocket=class {constructor(url){this.url=url;this.sent=[];this.closed=false;sockets.push(this);}send(value){this.sent.push(value);}close(){this.closed=true;}};
    plugin.recoveryTransport=()=>({eventTicket:async()=>"synthetic-secret-ticket",eventURL:()=>"wss://example.test/events"});
    plugin.commands.find(command=>command.id==="probe-notifications").callback();await tick();
    assert.equal(sockets.length,1);assert.equal(sockets[0].url.includes("synthetic-secret-ticket"),false);
    sockets[0].onopen({});sockets[0].onmessage({data:'{"type":"ready"}'});await tick();
    assert.equal(sockets[0].closed,true);assert.match(globalThis.__uiNotices.at(-1),/autenticada/);
    assert.ok(globalThis.__uiNotices.every(message=>!message.includes("synthetic-secret-ticket")));
  }finally{globalThis.WebSocket=original;}
});
