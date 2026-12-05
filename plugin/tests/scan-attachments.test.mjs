import test from "node:test";
import assert from "node:assert/strict";
import { scanAttachments } from "../src/scan-attachments.ts";

test("a pending move destination does not hide a case collision",async()=>{
  const source={list:async()=>["a.pdf","A.pdf"],readBinary:async()=>new Uint8Array()};
  await assert.rejects(scanAttachments(source,{list:async()=>[]},async()=>({get:async()=>null}),".obsidian",new Set(["a.pdf"])),/collision/);
});
