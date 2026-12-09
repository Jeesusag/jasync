import test from "node:test";
import assert from "node:assert/strict";
import { verifyResolvedFolderPath } from "../src/folder-path-check.ts";

const folder=path=>({path,kind:"folder"}),file=path=>({path,kind:"file"}),source=entries=>({listEntries:async()=>entries});
const create=path=>({version:4,type:"folder",action:"create",path});
const remove=path=>({version:4,type:"folder",action:"delete",path});
const move=(from,path)=>({version:4,type:"folder",action:"move",from,path});
test("folder verification requires exact directory and directory parents",async()=>{
  await verifyResolvedFolderPath(source([folder("parent"),folder("parent/empty")]),create("parent/empty"));
  for(const entries of [[file("parent"),folder("parent/empty")],[folder("parent/empty")],[folder("Parent"),folder("parent/empty")],[folder("parent"),file("parent/empty")],[folder("parent"),folder("parent/empty"),folder("PARENT/EMPTY")]]){
    await assert.rejects(verifyResolvedFolderPath(source(entries),create("parent/empty")),/requires review/);
  }
});
test("deletion verification retains any source descendant including excluded paths",async()=>{
  await verifyResolvedFolderPath(source([folder("other")]),remove("old"));
  for(const entries of [[folder("Old")],[file("old/private.tmp")],[folder("old/.git")],[file("OLD/child.md")]]){
    await assert.rejects(verifyResolvedFolderPath(source(entries),remove("old")),/requires review/);
  }
});
test("move verification requires an absent source and a noncolliding destination",async()=>{
  await verifyResolvedFolderPath(source([folder("new"),file("new/note.md")]),move("old","new"));
  for(const entries of [[folder("old"),folder("new")],[folder("new"),file("old/private.tmp")],[folder("NEW")],[file("new")]]){
    await assert.rejects(verifyResolvedFolderPath(source(entries),move("old","new")),/requires review/);
  }
  await assert.rejects(verifyResolvedFolderPath(source([]),move("old","old/sub")),/overlapping/);
});
test("case-only moves reject mixed source spelling and normalized aliases",async()=>{
  await verifyResolvedFolderPath(source([folder("NEW"),file("NEW/note.md")]),move("new","NEW"));
  await assert.rejects(verifyResolvedFolderPath(source([folder("NEW"),file("new/note.md")]),move("new","NEW")),/source requires review/);
  await assert.rejects(verifyResolvedFolderPath(source([folder("cafe\u0301")]),create("café")),/requires review/);
});
test("invalid or incomplete source listings never authorize a path",async()=>{
  await assert.rejects(verifyResolvedFolderPath(source([folder("new"),file("old\\child")]),move("old","new")),/Invalid vault path snapshot/);
  await assert.rejects(verifyResolvedFolderPath({listEntries:async()=>{throw new Error("read failed");}},remove("old")),/read failed/);
  await assert.rejects(verifyResolvedFolderPath(source([folder(".obsidian/private")]),create(".obsidian/private")),/Excluded/);
});
test("folder review retains the requested operation while listing paths",async()=>{
  let release,entered;const gate=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  const operation=create("original"),result=verifyResolvedFolderPath({listEntries:async()=>{entered();await gate;return [folder("original")];}},operation);
  await started;operation.path="other";release();await result;
});
