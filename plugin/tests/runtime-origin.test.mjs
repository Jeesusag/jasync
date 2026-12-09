import test from "node:test";
import assert from "node:assert/strict";
import { runtimeOriginHint } from "../src/runtime-origin.ts";

test("origin hints exclude paths and indicate opaque or invalid locations",()=>{
  assert.equal(runtimeOriginHint({origin:"https://localhost",protocol:"https:",host:"localhost"}),"https://localhost");
  assert.equal(runtimeOriginHint({origin:"null",protocol:"app:",host:"obsidian.md"}),"app://obsidian.md");
  assert.equal(runtimeOriginHint({origin:"null",protocol:"file:",host:""}),"No disponible o de origen opaco");
  assert.equal(runtimeOriginHint({origin:"null",protocol:"app:",host:"bad/path"}),"No disponible o de origen opaco");
});
