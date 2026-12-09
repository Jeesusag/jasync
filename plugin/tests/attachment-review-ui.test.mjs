import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const obsidian=`
export class TFile {} export class TFolder {}
export class Plugin {constructor(app){this.app=app;this.commands=new Map();} addStatusBarItem(){return {setText(){}};} addSettingTab(){} addCommand(c){this.commands.set(c.id,c);} registerEvent(){} registerDomEvent(){} registerInterval(){} async loadData(){return null;}}
export class App {} export class Notice {constructor(text){globalThis.reviewNotice=text;}}
export class Modal {constructor(){this.lines=[];this.buttons=[];this.titleEl={setText:v=>this.title=v};this.contentEl={owner:this,createEl:(_tag,options)=>{const line={text:options?.text??"",setText(v){this.text=v;}};this.lines.push(line);return line;}};} open(){globalThis.reviewModal=this;} close(){}}
export class Setting {constructor(el){this.owner=el.owner;} addButton(fn){const b={label:"",disabled:false,setButtonText(v){this.label=v;return this;},onClick(fn){this.click=fn;return this;},setDisabled(v){this.disabled=v;return this;}};fn(b);this.owner.buttons.push(b);return this;}}
export class PluginSettingTab {constructor(app,plugin){this.app=app;this.plugin=plugin;}}
`;
const preview={copy:"remote.bin",queuedCopy:"queued.bin",path:"original.bin",remoteOperationId:"remote-op",pendingOperationId:"local-op",cursor:"2"};
globalThis.reviewPreview=preview;
const bundled=await build({stdin:{contents:'export {default} from "./src/main.ts"; export {DownloadJournal} from "./src/download.ts"; export {OperationJournal} from "./src/queue.ts";',resolveDir:process.cwd(),loader:"ts"},bundle:true,write:false,platform:"node",format:"cjs",plugins:[{name:"stubs",setup(b){
  b.onResolve({filter:/^obsidian$/},()=>({path:"obsidian",namespace:"fake"}));
  b.onResolve({filter:/^\.\/resolve-attachment-conflict$/},()=>({path:"review",namespace:"fake"}));
  b.onLoad({filter:/.*/,namespace:"fake"},args=>({contents:args.path==="obsidian"?obsidian:`export async function previewQueuedAttachmentForReview(){globalThis.reviewPreviewCalls++;return globalThis.reviewPreview;} export async function prepareQueuedAttachmentForReview(_options,proof){globalThis.reviewPrepareCalls++;globalThis.reviewProof=proof;} export async function copyRemoteAttachmentForReview(){throw new Error("unexpected");}`,loader:"js"}));
}}]});
const moduleObject={exports:{}};new Function("module","exports",bundled.outputFiles[0].text)(moduleObject,moduleObject.exports);
const {default:Plugin,DownloadJournal,OperationJournal}=moduleObject.exports;

test("queued attachment review previews first and requires a separate explicit action",async()=>{
  const oldWindow=globalThis.window,oldDocument=globalThis.document,oldDownload=DownloadJournal.load,oldQueue=OperationJournal.load;
  globalThis.window={setTimeout:()=>1,clearTimeout(){},setInterval:()=>1};globalThis.document={visibilityState:"visible"};
  globalThis.reviewModal=null;globalThis.reviewPreviewCalls=0;globalThis.reviewPrepareCalls=0;
  DownloadJournal.load=async()=>({snapshot:()=>({inflight:{file_id:"file"}})});
  OperationJournal.load=async()=>({pending:async()=>[{fileId:"file"}]});
  try{
    const app={vault:{adapter:{},configDir:".obsidian",on:()=>({}),getFiles:()=>[],getAllLoadedFiles:()=>[]},workspace:{onLayoutReady:fn=>fn()},secretStorage:{getSecret:()=>"synthetic"}};
    const plugin=new Plugin(app);await plugin.onload();plugin.attachmentsEnabled=true;plugin.keySession={isUnlocked:true};plugin.deviceLink={deviceId:"20000000-0000-4000-8000-000000000001"};
    plugin.syncOptions=()=>({deviceId:plugin.deviceLink.deviceId,storage:()=>({}),isActive:()=>true});
    plugin.commands.get("review-attachment-experimental").callback();
    for(let i=0;i<100 && !globalThis.reviewModal;i++)await new Promise(resolve=>setTimeout(resolve,1));
    const modal=globalThis.reviewModal;assert.ok(modal);assert.equal(globalThis.reviewPreviewCalls,1);assert.equal(globalThis.reviewPrepareCalls,0);
    assert.match(modal.lines[0].text,/cola siguen intactos/);assert.match(modal.lines[1].text,/retirará esa edición de la cola/);
    assert.equal(modal.buttons[0].label,"Conservar y retirar de la cola");
    const link=plugin.deviceLink;plugin.deviceLink={...link};modal.buttons[0].click();
    assert.equal(globalThis.reviewPrepareCalls,0);assert.match(modal.lines[2].text,/sesión ya no está lista/);plugin.deviceLink=link;
    modal.buttons[0].click();
    for(let i=0;i<100 && !globalThis.reviewPrepareCalls;i++)await new Promise(resolve=>setTimeout(resolve,1));
    assert.equal(globalThis.reviewPrepareCalls,1);assert.equal(globalThis.reviewProof,preview);
  }finally{DownloadJournal.load=oldDownload;OperationJournal.load=oldQueue;globalThis.window=oldWindow;globalThis.document=oldDocument;}
});
