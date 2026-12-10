import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat,mkdir,open,readFile,readdir,rmdir,writeFile } from "node:fs/promises";
import { join } from "node:path";

// Explicit recovery of a local candidate; never installs into an Obsidian vault.
const name=process.argv[2];
if(process.argv.length!==3 || !/^jasync-previous-[A-Za-z0-9]{6}$/.test(name??""))throw new Error("Specify exactly one previous candidate name");
const root="dist",previous=join(root,name),source=join(previous,"jasync"),target=join(root,"jasync"),lock=join(root,".jasync-package-lock");
async function realDirectory(path){const info=await lstat(path);if(!info.isDirectory() || info.isSymbolicLink())throw new Error("Recovery path is not a real directory");}
await realDirectory(root);await realDirectory(previous);await realDirectory(source);
try{await mkdir(lock);}catch(error){if(error?.code==="EEXIST")throw new Error("Package lock exists; inspect it before recovery");throw error;}
try{
  const expected=["SHA256SUMS","THIRD_PARTY_LICENSES.txt","main.js","manifest.json"],names=(await readdir(source)).sort();
  if(names.length!==expected.length || names.some((name,index)=>name!==expected[index]))throw new Error("Previous candidate contains unexpected files; inspect manually");
  const bytes=new Map();
  for(const file of expected){
    const path=join(source,file),entry=await lstat(path);
    if(!entry.isFile() || entry.isSymbolicLink())throw new Error("Previous candidate contains an invalid file");
    const handle=await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW??0));
    try{
      const info=await handle.stat();if(!info.isFile() || info.dev!==entry.dev || info.ino!==entry.ino || info.size===0 || info.size>64*1024*1024)throw new Error("Previous candidate contains an invalid file");
      const content=await handle.readFile(),after=await handle.stat();
      if(content.length!==info.size || after.size!==info.size || after.mtimeMs!==info.mtimeMs || after.ctimeMs!==info.ctimeMs)throw new Error("Previous candidate changed during reading");bytes.set(file,content);
    }finally{await handle.close();}
  }
  const sums=["main.js","manifest.json","THIRD_PARTY_LICENSES.txt"].map(file=>`${createHash("sha256").update(bytes.get(file)).digest("hex")}  ${file}`).join("\n")+"\n";
  if(bytes.get("SHA256SUMS").toString("utf8")!==sums)throw new Error("Previous candidate checksums do not match");
  let manifest;try{manifest=JSON.parse(bytes.get("manifest.json").toString("utf8"));}catch{throw new Error("Invalid previous manifest");}
  if(manifest.id!=="jasync" || typeof manifest.version!=="string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(manifest.version))throw new Error("Invalid previous manifest");
  try{await mkdir(target);}catch(error){if(error?.code==="EEXIST")throw new Error("Package destination exists; inspect it before recovery");throw error;}
  try{
    for(const file of expected)await writeFile(join(target,file),bytes.get(file),{flag:"wx"});
    for(const file of expected)if(!(await readFile(join(target,file))).equals(bytes.get(file)))throw new Error("Recovered file verification failed");
  }catch(error){console.error("Incomplete destination retained for inspection; previous candidate remains unchanged");throw error;}
  console.log(`Recovered candidate ${manifest.version} in ${target}; previous candidate retained in ${source}`);
}finally{await rmdir(lock);}
