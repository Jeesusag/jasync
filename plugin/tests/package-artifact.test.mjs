import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp,mkdir,readFile,readdir,rename,rm,symlink,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execute=promisify(execFile),script=fileURLToPath(new URL("../package-artifact.mjs",import.meta.url));
const recovery=fileURLToPath(new URL("../recover-artifact.mjs",import.meta.url));
async function fixture(){
  const dir=await mkdtemp(join(tmpdir(),"jasync-package-test-"));
  await writeFile(join(dir,"manifest.json"),JSON.stringify({id:"jasync",version:"1.2.3"}));
  await writeFile(join(dir,"package.json"),JSON.stringify({version:"1.2.3"}));
  await writeFile(join(dir,"main.js"),"synthetic first build");await writeFile(join(dir,"THIRD_PARTY_LICENSES.txt"),"synthetic license");
  return dir;
}
const run=dir=>execute(process.execPath,[script],{cwd:dir});

test("packaging publishes complete hashed candidates and retains the previous directory",async()=>{
  const dir=await fixture();try{
    await run(dir);const previous=join(dir,"dist/jasync");
    await writeFile(join(previous,"unknown.txt"),"retain this synthetic file");
    await writeFile(join(dir,"main.js"),"synthetic second build");await run(dir);
    const names=await readdir(join(dir,"dist")),backups=names.filter(name=>name.startsWith("jasync-previous-"));assert.equal(backups.length,1);
    assert.equal(await readFile(join(dir,"dist",backups[0],"jasync/main.js"),"utf8"),"synthetic first build");
    assert.equal(await readFile(join(dir,"dist",backups[0],"jasync/unknown.txt"),"utf8"),"retain this synthetic file");
    const candidate=join(dir,"dist/jasync"),sums=await readFile(join(candidate,"SHA256SUMS"),"utf8");
    for(const file of ["main.js","manifest.json","THIRD_PARTY_LICENSES.txt"]){const bytes=await readFile(join(candidate,file));assert.ok(sums.includes(`${createHash("sha256").update(bytes).digest("hex")}  ${file}\n`));}
    assert.equal(await readFile(join(candidate,"main.js"),"utf8"),"synthetic second build");
  }finally{await rm(dir,{recursive:true,force:true});}
});

test("failed preparation preserves the published candidate and retains staging for inspection",async()=>{
  const dir=await fixture();try{
    await run(dir);const candidate=join(dir,"dist/jasync"),before=await readFile(join(candidate,"SHA256SUMS"),"utf8");
    await writeFile(join(dir,"main.js"),"new synthetic content");await writeFile(join(dir,"THIRD_PARTY_LICENSES.txt"),"");
    await assert.rejects(run(dir));
    assert.equal(await readFile(join(candidate,"SHA256SUMS"),"utf8"),before);
    assert.equal(await readFile(join(candidate,"main.js"),"utf8"),"synthetic first build");
    const names=await readdir(join(dir,"dist"));assert.equal(names.filter(name=>name.startsWith(".jasync-stage-")).length,1);assert.ok(!names.includes(".jasync-package-lock"));
    await writeFile(join(dir,"THIRD_PARTY_LICENSES.txt"),"synthetic license");
    await assert.rejects(run(dir),/Unresolved package staging/);
    assert.equal(await readFile(join(candidate,"main.js"),"utf8"),"synthetic first build");
  }finally{await rm(dir,{recursive:true,force:true});}
});

test("an interrupted replacement requires recovery before another candidate is published",async()=>{
  const dir=await fixture();try{
    await run(dir);
    const root=join(dir,"dist"),backup=join(root,"jasync-previous-interrupted");await mkdir(backup);
    await rename(join(root,"jasync"),join(backup,"jasync"));
    const staged=join(root,".jasync-stage-interrupted");await mkdir(staged);await writeFile(join(staged,"partial"),"synthetic partial candidate");
    await assert.rejects(run(dir),/Unresolved package staging/);
    assert.equal(await readFile(join(backup,"jasync/main.js"),"utf8"),"synthetic first build");
    assert.equal(await readFile(join(staged,"partial"),"utf8"),"synthetic partial candidate");
    await rename(staged,join(dir,"inspected-stage"));
    await assert.rejects(run(dir),/destination is missing/);
    await rename(join(backup,"jasync"),join(root,"jasync"));
    await run(dir);
    assert.equal(await readFile(join(root,"jasync/main.js"),"utf8"),"synthetic first build");
    assert.equal(await readFile(join(dir,"inspected-stage/partial"),"utf8"),"synthetic partial candidate");
  }finally{await rm(dir,{recursive:true,force:true});}
});

test("packaging refuses an existing lock or a symlinked candidate",async()=>{
  const dir=await fixture();try{
    await mkdir(join(dir,"dist"));await mkdir(join(dir,"dist/.jasync-package-lock"));
    await assert.rejects(run(dir),/Package lock exists/);
    await rm(join(dir,"dist/.jasync-package-lock"),{recursive:true});
    await mkdir(join(dir,"unrelated"));await writeFile(join(dir,"unrelated/keep"),"safe");await symlink(join(dir,"unrelated"),join(dir,"dist/jasync"),"dir");
    await assert.rejects(run(dir),/not a real directory/);assert.equal(await readFile(join(dir,"unrelated/keep"),"utf8"),"safe");
  }finally{await rm(dir,{recursive:true,force:true});}
});

test("explicit recovery copies a verified previous candidate without replacing or removing it",async()=>{
  const dir=await fixture();try{
    await run(dir);const root=join(dir,"dist"),previous=join(root,"jasync-previous-abcdef");await mkdir(previous);
    await rename(join(root,"jasync"),join(previous,"jasync"));await mkdir(join(root,".jasync-stage-incomplete"));
    await execute(process.execPath,[recovery,"jasync-previous-abcdef"],{cwd:dir});
    assert.equal(await readFile(join(root,"jasync/main.js"),"utf8"),"synthetic first build");
    assert.equal(await readFile(join(previous,"jasync/main.js"),"utf8"),"synthetic first build");
    await assert.rejects(execute(process.execPath,[recovery,"jasync-previous-abcdef"],{cwd:dir}),/destination exists/);
    assert.ok((await readdir(root)).includes(".jasync-stage-incomplete"));
  }finally{await rm(dir,{recursive:true,force:true});}
});

test("recovery refuses changed, extra or linked files before creating a destination",async()=>{
  for(const defect of ["changed","extra","symlink"]){
    const dir=await fixture();try{
      await run(dir);const root=join(dir,"dist"),previous=join(root,"jasync-previous-abcdef");await mkdir(previous);
      await rename(join(root,"jasync"),join(previous,"jasync"));const source=join(previous,"jasync");
      if(defect==="changed")await writeFile(join(source,"main.js"),"changed");
      if(defect==="extra")await writeFile(join(source,"unknown"),"retain");
      if(defect==="symlink"){await rm(join(source,"main.js"));await symlink(join(dir,"main.js"),join(source,"main.js"));}
      await assert.rejects(execute(process.execPath,[recovery,"jasync-previous-abcdef"],{cwd:dir}));
      assert.ok(!(await readdir(root)).includes("jasync"));assert.ok((await readdir(root)).includes("jasync-previous-abcdef"));
    }finally{await rm(dir,{recursive:true,force:true});}
  }
});
