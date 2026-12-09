// Standalone synthetic measurement, not a correctness test or a mobile benchmark.
// Run each mode in a separate process with --expose-gc.
import assert from "node:assert/strict";
import { encodeBase64,equalsBase64 } from "../src/base64.ts";

const mode=process.argv[2];
if(!["full","chunked"].includes(mode) || typeof globalThis.gc!=="function")throw new Error("Use node --expose-gc tests/bench-attachment-comparison.mjs full|chunked");
const bytes=new Uint8Array(16*1024*1024);
for(let i=0;i<bytes.length;i++)bytes[i]=(i*73+19)&255;
const expected=encodeBase64(bytes);
globalThis.gc();
const before=process.memoryUsage(),start=performance.now();
// Keep the full-size temporary alive through the measurement. The chunked
// method holds only its current fragment; neither method mutates the fixture.
let temporary;
const equal=mode==="full"?(temporary=encodeBase64(bytes))===expected:equalsBase64(bytes,expected);
assert.equal(equal,true);
const elapsedMs=performance.now()-start,after=process.memoryUsage();
assert.equal(temporary===undefined,mode==="chunked");
process.stdout.write(JSON.stringify({mode,bytes:bytes.length,elapsedMs:Math.round(elapsedMs*10)/10,rssDeltaBytes:after.rss-before.rss,heapDeltaBytes:after.heapUsed-before.heapUsed,externalDeltaBytes:after.external-before.external,measurement:"one process; end delta, not peak or mobile"})+"\n");
