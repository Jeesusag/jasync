import test from "node:test";
import assert from "node:assert/strict";
import { validatePath, collisionKey } from "../src/paths.ts";

test("rejects traversal, excluded and nonportable paths", () => {
  for (const path of ["../secret", "/absolute", "a//b", "a\\b", "C:/x", ".obsidian/data", ".GIT/config", "x/NUL.txt", "a/trailing.", "a/space ", "a/e\u0301.md", "a/x\u0000y"]) {
    assert.throws(() => validatePath(path), path);
  }
  validatePath("Notas/árbol.md");
  assert.equal(collisionKey("Notas/A.md"), collisionKey("notas/a.md"));
});
