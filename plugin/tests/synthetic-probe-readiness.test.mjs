import test from "node:test";
import assert from "node:assert/strict";
import { checkSyntheticProbeReadiness,SyntheticProbeReview } from "../src/synthetic-probe-readiness.ts";

test("synthetic probe stops before writing when prior work or remote history exists",async()=>{
  for(const scenario of ["upload","download","history"]){
    let requests=0;
    const outgoing={pending:async()=>scenario==="upload"?[{operationId:"synthetic"}]:[]};
    const incoming={snapshot:()=>({cursor:"7",inflight:scenario==="download"?{cursor:"8"}:null})};
    const remote={changes:async cursor=>{requests++;assert.equal(cursor,"7");return scenario==="history"?[{cursor:"8"}]:[];}};
    await assert.rejects(checkSyntheticProbeReadiness(outgoing,incoming,remote),error=>error instanceof SyntheticProbeReview && error.reason===(scenario==="history"?"history":"pending"));
    assert.equal(requests,scenario==="history"?1:0);
  }
});

test("a clear cursor permits the probe and transport failure is not mistaken for success",async()=>{
  const outgoing={pending:async()=>[]},incoming={snapshot:()=>({cursor:"0",inflight:null})};
  await checkSyntheticProbeReadiness(outgoing,incoming,{changes:async()=>[]});
  await assert.rejects(checkSyntheticProbeReadiness(outgoing,incoming,{changes:async()=>{throw new Error("offline");}}),/offline/);
});
