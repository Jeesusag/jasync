import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Build first; this creates a local, private candidate, never a release.
const manifestBytes=await readFile("manifest.json"),manifest=JSON.parse(manifestBytes.toString("utf8"));
const pkg=JSON.parse(await readFile("package.json","utf8"));
if(manifest.id!=="jasync" || manifest.version!==pkg.version ||
   !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(pkg.version))throw new Error("Plugin manifest and package version must agree");

const root="dist",directory=join(root,"jasync"),lock=join(root,".jasync-package-lock");
await mkdir(root,{recursive:true});
const rootInfo=await lstat(root);
if(!rootInfo.isDirectory() || rootInfo.isSymbolicLink())throw new Error("Artifact directory must be a real directory");
try{await mkdir(lock);}catch(error){if(error?.code==="EEXIST")throw new Error("Package lock exists; inspect a possible interrupted build before removing it");throw error;}
let stage,backup;
try{
  const entries=await readdir(root);
  if(entries.some(name=>name.startsWith(".jasync-stage-")))throw new Error("Unresolved package staging exists; inspect it before rebuilding");
  let current;
  try{current=await lstat(directory);}catch(error){if(error?.code!=="ENOENT")throw error;}
  if(!current && entries.some(name=>name.startsWith("jasync-previous-")))throw new Error("Package destination is missing while previous candidates exist; inspect recovery before rebuilding");
  if(current && (!current.isDirectory() || current.isSymbolicLink()))throw new Error("Existing package is not a real directory");
  stage=await mkdtemp(join(root,".jasync-stage-"));
  const files=["main.js","manifest.json","THIRD_PARTY_LICENSES.txt"],checksums=[];
  for(const file of files){
    // Write the exact bytes that are hashed; never reread a changing source.
    const bytes=file==="manifest.json"?manifestBytes:await readFile(file);
    if(!bytes.length)throw new Error(`Empty artifact: ${file}`);
    await writeFile(join(stage,file),bytes,{flag:"wx"});
    checksums.push(`${createHash("sha256").update(bytes).digest("hex")}  ${file}`);
  }
  await writeFile(join(stage,"SHA256SUMS"),checksums.join("\n")+"\n",{flag:"wx"});
  let existing;
  try{existing=await lstat(directory);}catch(error){if(error?.code!=="ENOENT")throw error;}
  if(existing){
    if(!existing.isDirectory() || existing.isSymbolicLink())throw new Error("Existing package is not a real directory");
    // Retain every previous file, including unknown files, for manual recovery.
    backup=await mkdtemp(join(root,"jasync-previous-"));
    await rename(directory,join(backup,"jasync"));
  }
  await rename(stage,directory);stage=undefined;
  console.log(`Prepared experimental plugin ${pkg.version} in ${directory}`);
  if(backup)console.log(`Previous candidate retained in ${join(backup,"jasync")}`);
}catch(error){
  // Do not discard a prepared candidate or a previous one after an uncertain
  // rename. Their paths are local artifact names and contain no vault data.
  if(stage)console.error(`Candidate retained in ${stage}`);
  if(backup)console.error(`Inspect previous candidate in ${join(backup,"jasync")}`);
  throw error;
}finally{await rmdir(lock);}
