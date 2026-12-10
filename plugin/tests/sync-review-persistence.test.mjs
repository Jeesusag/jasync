import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const obsidian=`
export class TFile {} export class TFolder {}
export class Plugin {constructor(app){this.app=app;} addStatusBarItem(){return {setText(){}};} addSettingTab(){} addCommand(){} registerEvent(){} registerDomEvent(){} registerInterval(){}}
export class App {} export class Modal {} export class Notice {constructor(text){globalThis.syncReviewNotice=text;}}
export class Setting {} export class PluginSettingTab {constructor(app,plugin){this.app=app;this.plugin=plugin;}}
`;
const bundled=await build({stdin:{contents:'export {default} from "./src/main.ts"; export {NetworkError} from "./src/retry.ts";',resolveDir:process.cwd(),loader:"ts"},bundle:true,write:false,platform:"node",format:"cjs",plugins:[{name:"stubs",setup(b){
  b.onResolve({filter:/^obsidian$/},()=>({path:"obsidian",namespace:"test"}));
  b.onResolve({filter:/^\.\/sync-conflict-cycle$/},()=>({path:"sync",namespace:"test"}));
  b.onLoad({filter:/.*/,namespace:"test"},args=>({contents:args.path==="obsidian"?obsidian:"export async function syncWithConflictCopies(){globalThis.syncReviewEntered?.();if(globalThis.syncReviewGate)await globalThis.syncReviewGate;if(globalThis.syncReviewFailure)throw globalThis.syncReviewFailure;}",loader:"js"}));
}}]});
const mod={exports:{}};new Function("module","exports",bundled.outputFiles[0].text)(mod,mod.exports);const {default:Plugin,NetworkError}=mod.exports;

test("review pause survives restart and clears only after a successful manual cycle",async()=>{
  const oldWindow=globalThis.window,oldDocument=globalThis.document;globalThis.window={setTimeout:()=>1,clearTimeout(){},setInterval:()=>1};globalThis.document={visibilityState:"visible"};
  let failMarker=false;const files=new Map(),adapter={exists:async path=>files.has(path),read:async path=>{if(!files.has(path))throw new Error("missing");return files.get(path);},write:async(path,value)=>{if(failMarker && path.includes("sync-review"))throw new Error("disk failure");files.set(path,value);}};
  const app={vault:{adapter,configDir:".obsidian",on:()=>({}),getFiles:()=>[],getAllLoadedFiles:()=>[]},workspace:{onLayoutReady:fn=>fn()},secretStorage:{getSecret:()=>"A".repeat(43)}};
  let settings={version:1,autoSync:true,deviceLink:{serverUrl:"https://example.test",vaultId:"10000000-0000-4000-8000-000000000001",deviceId:"20000000-0000-4000-8000-000000000001",secretId:"jasync-20000000000040008000000000000001"}};
  async function open(){const p=new Plugin(app);p.loadData=async()=>structuredClone(settings);p.saveData=async value=>{settings=structuredClone(value);};await p.onload();p.keySession={isUnlocked:true,activeFor:()=>()=>true};p.loadObservedPaths=async()=>{};p.syncOptions=()=>({});p.ensureNotifications=()=>{};return p;}
  try{
    const first=await open();globalThis.syncReviewFailure=new Error("synthetic private details");
    await assert.rejects(first.syncTestVault(),/synthetic private details/);assert.equal(first.autoPaused,true);
    assert.ok([...files.keys()].some(path=>path.includes("sync-review")));
    for(const [path,value] of files)if(path.includes("sync-review"))assert.doesNotMatch(value,/synthetic private details/);
    const reopened=await open();assert.equal(reopened.autoPaused,true);assert.equal(reopened.syncReviewRequired,true);
    await reopened.setAutoSync(false);await reopened.setAutoSync(true);assert.equal(reopened.autoPaused,true);
    globalThis.syncReviewFailure=null;await reopened.syncTestVault();assert.equal(reopened.autoPaused,false);assert.equal(reopened.syncReviewRequired,false);
    const again=await open();assert.equal(again.autoPaused,false);assert.equal(again.syncReviewRequired,false);
    globalThis.syncReviewFailure=new NetworkError();await assert.rejects(again.syncTestVault(),NetworkError);
    assert.equal(again.autoPaused,false);assert.equal((await open()).syncReviewRequired,false);
    globalThis.syncReviewFailure=null;let release,entered;globalThis.syncReviewGate=new Promise(resolve=>{release=resolve;});
    const started=new Promise(resolve=>{entered=resolve;});globalThis.syncReviewEntered=entered;
    const running=again.syncTestVault();await started;const interrupted=await open();assert.equal(interrupted.syncReviewRequired,true);assert.equal(interrupted.autoPaused,true);
    release();await running;delete globalThis.syncReviewGate;delete globalThis.syncReviewEntered;
    globalThis.syncReviewEntered=()=>{failMarker=true;};globalThis.syncReviewFailure=new NetworkError();
    await assert.rejects(again.syncTestVault(),error=>error.name==="SyncCheckpointError" && error.networkError instanceof NetworkError && error.storageError.message==="disk failure");
    assert.equal(again.autoPaused,true);failMarker=false;delete globalThis.syncReviewEntered;globalThis.syncReviewFailure=null;
    const recovered=await open();assert.equal(recovered.autoPaused,true);await recovered.syncTestVault();assert.equal(recovered.syncReviewRequired,false);
    failMarker=true;globalThis.syncReviewFailure=new Error("synthetic local failure");globalThis.syncReviewNotice=null;
    await assert.rejects(recovered.syncTestVault(),/disk failure/);assert.equal(recovered.autoPaused,true);
    assert.match(globalThis.syncReviewNotice,/no se pudo guardar la pausa/);failMarker=false;
    const slot=[...files.keys()].find(path=>path.includes("sync-review"));files.set(slot,"damaged");
    const damaged=await open();assert.equal(damaged.autoPaused,true);assert.equal(damaged.syncReviewRequired,true);
  }finally{delete globalThis.syncReviewFailure;delete globalThis.syncReviewGate;delete globalThis.syncReviewEntered;globalThis.window=oldWindow;globalThis.document=oldDocument;}
});
