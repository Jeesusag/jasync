import test from "node:test";
import assert from "node:assert/strict";
import { findCommittedLegacy } from "../src/legacy-committed.ts";

const op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"1",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
const device="20000000-0000-4000-8000-000000000001";
const revision={cursor:"2",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};
test("legacy recovery checks every field and does not treat absence as cancellation",async()=>{
  const source=value=>({history:async()=>value});
  assert.equal(await findCommittedLegacy(op,device,source([revision]),()=>{}),"2");
  await assert.rejects(findCommittedLegacy(op,device,source([{...revision,ciphertext:"AQAAAAAAAAAAAAAAAAAAAA=="}]),()=>{}),/differs from queued/);
  await assert.rejects(findCommittedLegacy(op,device,source([]),()=>{}),/requires reconciliation/);
  let calls=0;await assert.rejects(findCommittedLegacy(op,device,{history:async()=>{calls++;return [{...revision,operation_id:crypto.randomUUID()}];}},()=>{}),/Invalid legacy operation history/);assert.equal(calls,2);
});
