import test from "node:test";
import assert from "node:assert/strict";
import { GuardedBinaryVault } from "../src/guarded-binary-vault.ts";

test("portable adapter permits replay but never overwrites an existing binary",async()=>{
  let bytes=Uint8Array.of(1,2,3),creates=0;
  const source={list:async()=>["a.pdf"],readBinary:async()=>bytes.slice()};
  const target={allPaths:()=>["a.pdf"],createBinary:async()=>{creates++;}};
  const vault=new GuardedBinaryVault(source,target);
  await vault.processBinary("a.pdf",current=>current);
  await assert.rejects(vault.processBinary("a.pdf",()=>Uint8Array.of(4)),/explicit review/);
  await assert.rejects(vault.processBinary("a.pdf",current=>{current[0]=9;return current;}),/explicit review/);
  assert.deepEqual(bytes,Uint8Array.of(1,2,3));assert.equal(creates,0);
});
