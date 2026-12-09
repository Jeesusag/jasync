import test from "node:test";
import assert from "node:assert/strict";
import { validatePath, collisionKey,legacyCollisionKey,validateNewPortablePath } from "../src/paths.ts";

test("rejects traversal, excluded and nonportable paths", () => {
  for (const path of ["../secret", "/absolute", "a//b", "a\\b", "C:/x", ".obsidian/data", ".GIT/config", "x/NUL.txt", "a/trailing.", "a/space ", "a/e\u0301.md", "a/x\u0000y"]) {
    assert.throws(() => validatePath(path), path);
  }
  validatePath("Notas/árbol.md");
  assert.equal(collisionKey("Notas/A.md"), collisionKey("notas/a.md"));
});

test("new paths enforce byte limits without rejecting historical names",()=>{
  const allowed="界".repeat(84)+".md",long="界".repeat(85)+".md";
  assert.equal(new TextEncoder().encode(allowed).length,255);
  validateNewPortablePath(`folder/${allowed}`);
  validatePath(`folder/${long}`);
  assert.throws(()=>validateNewPortablePath(`folder/${long}`),/UTF-8 byte limit/);
});

test("new paths reject malformed UTF-16 while historical paths remain readable",()=>{
  for(const path of ["bad\ud800.md","bad\udc00.bin","bad\ud800x.md","bad\udc00\ud800.md","\ud800/child.md"]){
    validatePath(path);
    assert.throws(()=>validateNewPortablePath(path),/unpaired surrogate/);
  }
  validateNewPortablePath("folder/😀-\ufffd.md");
  assert.deepEqual(new TextEncoder().encode("bad\ud800.md"),new TextEncoder().encode("bad\ufffd.md"));
  assert.notEqual(legacyCollisionKey("bad\ud800.md"),legacyCollisionKey("bad\ufffd.md"));
  assert.equal(collisionKey("bad\ud800.md"),collisionKey("bad\ufffd.md"));
  assert.notEqual(collisionKey("😀.md"),collisionKey("�.md"));
});

test("new paths reject an excessive total byte length without hiding historical paths",()=>{
  const component="界".repeat(80),tooLong=Array(18).fill(component).join("/")+"/note.md";
  assert.ok(tooLong.length<4096);assert.ok(new TextEncoder().encode(tooLong).length>4095);
  validatePath(tooLong);
  assert.throws(()=>validateNewPortablePath(tooLong),/Path exceeds portable UTF-8 byte limit/);
  const shorter=Array(16).fill(component).join("/")+"/note.md";
  assert.ok(new TextEncoder().encode(shorter).length<4096);validateNewPortablePath(shorter);
});

test("lossy collision keys match the UTF-8 round trip for mixed surrogate sequences",()=>{
  const units=[0x61,0xd800,0xdbff,0xdc00,0xdfff,0xfffd,0x5a];let state=19;
  const encoder=new TextEncoder(),decoder=new TextDecoder("utf-8",{fatal:true});
  for(let n=0;n<1000;n++){
    let path="";for(let i=0;i<12;i++){state=(state*1664525+1013904223)>>>0;path+=String.fromCharCode(units[state%units.length]);}
    path+=".md";
    assert.equal(collisionKey(path),decoder.decode(encoder.encode(path)).normalize("NFC").toLowerCase());
  }
});
