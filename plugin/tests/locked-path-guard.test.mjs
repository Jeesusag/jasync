import test from "node:test";
import assert from "node:assert/strict";
import { LockedPathGuard } from "../src/locked-path-guard.ts";

class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
test("locked path marker survives restart without recording file names",async()=>{
  const storage=new Storage(),guard=new LockedPathGuard(storage);assert.deepEqual(await guard.snapshot(),{version:1,generation:0,dirty:false});
  await guard.observe();await guard.observe();const state=await new LockedPathGuard(storage).snapshot();
  assert.equal(state.dirty,true);assert.equal(state.generation,2);assert.deepEqual(Object.keys(JSON.parse(storage.data)).sort(),["dirty","generation","version"]);
  await guard.acknowledge(state.generation);assert.equal((await new LockedPathGuard(storage).snapshot()).dirty,false);
});
test("a new event during review invalidates its acknowledgement",async()=>{
  const storage=new Storage(),guard=new LockedPathGuard(storage);await guard.observe();const snapshot=await guard.snapshot();
  await guard.observe();await assert.rejects(guard.acknowledge(snapshot.generation),/changed during review/);
  assert.equal((await new LockedPathGuard(storage).snapshot()).dirty,true);
});
test("failed writes and corrupt markers fail closed",async()=>{
  const storage=new Storage(),guard=new LockedPathGuard(storage);await guard.observe();storage.fail=true;
  await assert.rejects(guard.acknowledge(1),/disk full/);await assert.rejects(guard.snapshot(),/reopened/);
  storage.fail=false;assert.equal((await new LockedPathGuard(storage).snapshot()).dirty,true);
  storage.data='{"version":1,"dirty":false,"generation":0}';await assert.rejects(new LockedPathGuard(storage).snapshot(),/Invalid/);
});
test("session invalidation during acknowledgement preserves the warning",async()=>{
  const storage=new Storage(),guard=new LockedPathGuard(storage);await guard.observe();
  let active=true;const original=storage.read.bind(storage);storage.read=async()=>{const raw=await original();active=false;return raw;};
  await assert.rejects(guard.acknowledge(1,()=>{if(!active)throw new Error("session closed");}),/session closed/);
  storage.read=original;assert.equal((await new LockedPathGuard(storage).snapshot()).dirty,true);
});
test("session invalidation during marker replacement restores the warning before queued events",async()=>{
  const storage=new Storage(),guard=new LockedPathGuard(storage);await guard.observe();
  let active=true;const replace=storage.replace.bind(storage);
  storage.replace=async raw=>{await replace(raw);if(!JSON.parse(raw).dirty)active=false;};
  const acknowledgement=guard.acknowledge(1,()=>{if(!active)throw new Error("session closed");});
  const newEvent=guard.observe();await assert.rejects(acknowledgement,/session closed/);await newEvent;
  assert.deepEqual(await new LockedPathGuard(storage).snapshot(),{version:1,generation:2,dirty:true});
});
test("conflicting duplicated dirty fields do not clear the locked-path warning",async()=>{
  const storage=new Storage();storage.data='{"version":1,"generation":1,"dirty":true,"dir\\u0074y":false}';
  const guard=new LockedPathGuard(storage);
  await assert.rejects(guard.snapshot(),/Duplicate/);await assert.rejects(guard.acknowledge(1),/Duplicate/);
  assert.match(storage.data,/"dirty":true/);
});
