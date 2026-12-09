import test from "node:test";
import assert from "node:assert/strict";
import { pathBaseFingerprint } from "../src/path-base-fingerprint.ts";

test("base fingerprint matches canonical JSON for Unicode and chunk boundaries",async()=>{
  for(const content of ["","a\u0000\"\\\n","\ud800","\ud801","x".repeat(65535)+"😀"+"\udfff","á".repeat(70000)]){
    const bytes=new TextEncoder().encode(JSON.stringify(["jasync-path-base",1,content]));
    const expected=Buffer.from(await crypto.subtle.digest("SHA-256",bytes)).toString("base64");
    assert.equal(await pathBaseFingerprint(content),expected);
  }
  assert.notEqual(await pathBaseFingerprint("\ud800"),await pathBaseFingerprint("\ud801"));
});
