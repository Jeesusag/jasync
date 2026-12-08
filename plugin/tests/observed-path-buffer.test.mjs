import test from "node:test";
import assert from "node:assert/strict";
import { attemptObservedPath } from "../src/observed-path-buffer.ts";

test("review and failed processing retain the original event ahead of later events",async()=>{
  const move={type:"move",from:"before.md",to:"after.md"},deletion={type:"delete",path:"other.md"},queue=[move,deletion];
  assert.equal(await attemptObservedPath(queue,async()=>"review"),"review");assert.deepEqual(queue,[move,deletion]);
  await assert.rejects(attemptObservedPath(queue,async()=>{throw new Error("storage failed");}),/storage failed/);
  assert.deepEqual(queue,[move,deletion]);
  assert.equal(await attemptObservedPath(queue,async event=>{assert.equal(event,move);return "recorded";}),"recorded");
  assert.deepEqual(queue,[deletion]);
});

test("deferred events remain ordered and mark their paths until retried",async()=>{
  const move={type:"folder-move",from:"before",to:"after"},queue=[move,{type:"folder-delete",path:"other"}];
  assert.equal(await attemptObservedPath(queue,async()=>"deferred"),"deferred");
  assert.equal(queue[0],move);assert.equal(move.deferred,true);assert.equal(queue.length,2);
  assert.equal(await attemptObservedPath(queue,async()=>"untracked"),"untracked");assert.equal(queue.length,1);
});
