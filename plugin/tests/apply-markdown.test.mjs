import test from "node:test";
import assert from "node:assert/strict";
import { applyMarkdown, LocalConflict } from "../src/apply-markdown.ts";

class Vault {
  files=new Map(); beforeProcess=null; fail=false;
  allPaths(){return [...this.files.keys()];}
  async createText(path,text){if(this.files.has(path))throw new Error("exists");if(this.fail)throw new Error("disk full");this.files.set(path,text);}
  async processText(path,fn){if(this.beforeProcess)this.beforeProcess();if(!this.files.has(path))throw new Error("missing");const next=fn(this.files.get(path));if(this.fail)throw new Error("disk full");this.files.set(path,next);}
}
test("applies matching base and blocks concurrent human edits",async()=>{
  const v=new Vault();v.files.set("note.md","base");
  await applyMarkdown(v,"note.md","base","remote");assert.equal(v.files.get("note.md"),"remote");
  await applyMarkdown(v,"note.md","base","remote");assert.equal(v.files.get("note.md"),"remote");
  v.beforeProcess=()=>v.files.set("note.md","human edit");
  await assert.rejects(applyMarkdown(v,"note.md","remote","new remote"),LocalConflict);
  assert.equal(v.files.get("note.md"),"human edit");
});
test("creation never overwrites and path conflicts are blocked",async()=>{
  const v=new Vault();await applyMarkdown(v,"note.md",null,"remote");
  await assert.rejects(applyMarkdown(v,"note.md",null,"overwrite"),LocalConflict);
  await assert.rejects(applyMarkdown(v,"NOTE.md",null,"overwrite"),LocalConflict);
  await assert.rejects(applyMarkdown(v,"../note.md",null,"overwrite"));
  await assert.rejects(applyMarkdown(v,".obsidian/private.md",null,"overwrite"));
  await assert.rejects(applyMarkdown(v,"image.png",null,"overwrite"));
  assert.equal(v.files.get("note.md"),"remote");
});
test("write errors leave the original intact",async()=>{
  const v=new Vault();v.files.set("note.md","base");v.fail=true;
  await assert.rejects(applyMarkdown(v,"note.md","base","remote"));assert.equal(v.files.get("note.md"),"base");
});
test("decomposed Unicode already on disk blocks a colliding incoming path",async()=>{
  const v=new Vault(), existing="cafe\u0301.md";
  v.files.set(existing,"local");
  await assert.rejects(applyMarkdown(v,"caf\u00e9.md",null,"remote"),LocalConflict);
  assert.deepEqual([...v.files.entries()],[[existing,"local"]]);
});
test("rejects excluded remote paths and colliding parent directories",async()=>{
  const v=new Vault();
  v.files.set("Notes","existing folder");
  await assert.rejects(applyMarkdown(v,"notes/new.md",null,"remote"),LocalConflict);
  await assert.rejects(applyMarkdown(v,"draft.tmp/new.md",null,"remote"),/excluded/);
  assert.deepEqual([...v.files.entries()],[["Notes","existing folder"]]);
});
test("lossy historical names block replacement-character aliases before writing",async()=>{
  const v=new Vault(),legacy="bad\ud800.md";v.files.set(legacy,"local");
  await assert.rejects(applyMarkdown(v,"bad\ufffd.md",null,"remote"),LocalConflict);
  assert.deepEqual([...v.files.entries()],[[legacy,"local"]]);
  const folder=new Vault();folder.files.set("dir\ud800","local directory");
  await assert.rejects(applyMarkdown(folder,"dir\ufffd/new.md",null,"remote"),LocalConflict);
});
