import { TFile, TFolder, type Vault } from "obsidian";
import type { MarkdownVault } from "./apply-markdown";
import type { FolderPathEntry,FolderPathSource } from "./folder-path-check";
import { maxAttachmentBytes } from "./attachment-payload.ts";
import { AttachmentReadInconsistentError,AttachmentTooLargeError } from "./attachment-size-error.ts";

/** Read-only adapter; reconciliation and mutations remain engine concerns. */
export class ObsidianFolderPathSource implements FolderPathSource{
  constructor(private readonly vault:Vault){}
  async listEntries():Promise<FolderPathEntry[]>{
    const files=this.vault.getAllLoadedFiles();if(files.length>10000)throw new Error("Vault scan limit exceeded");
    return files.map(file=>{
      if(file instanceof TFile)return {path:file.path,kind:"file" as const};
      if(file instanceof TFolder)return {path:file.path,kind:"folder" as const};
      throw new Error("Unsupported vault entry");
    });
  }
}

/** Adapter is separate so the sync engine can be exercised without Obsidian. */
export class ObsidianMarkdownVault implements MarkdownVault {
  private readonly vault: Vault;
  constructor(vault: Vault) { this.vault = vault; }
  allPaths(): string[] { return this.vault.getAllLoadedFiles().map(file => file.path); }
  private async ensureParents(path:string):Promise<()=>void>{
    const parts=path.split("/");parts.pop();let current="";const parents:Array<{path:string;folder:TFolder}>=[];
    const verify=()=>{for(const parent of parents)if(parent.folder.path!==parent.path || this.vault.getAbstractFileByPath(parent.path)!==parent.folder)throw new Error("Destination folder changed during creation");};
    for(const part of parts){
      verify();
      current=current?`${current}/${part}`:part;
      let existing=this.vault.getAbstractFileByPath(current);
      if(existing && !(existing instanceof TFolder))throw new Error("Destination folder is blocked");
      if(!existing){await this.vault.createFolder(current);verify();existing=this.vault.getAbstractFileByPath(current);}
      if(!(existing instanceof TFolder) || existing.path!==current)throw new Error("Destination folder changed during creation");
      parents.push({path:current,folder:existing});
    }
    verify();return verify;
  }
  async createText(path: string, text: string): Promise<void> {const verify=await this.ensureParents(path);verify();await this.vault.create(path,text);}
  async createBinary(path:string,bytes:Uint8Array<ArrayBuffer>):Promise<void>{const contents=bytes.slice().buffer,verify=await this.ensureParents(path);verify();await this.vault.createBinary(path,contents);}
  async listBinary():Promise<string[]>{return this.vault.getFiles().map(file=>file.path);}
  async binarySizeHint(path:string):Promise<number>{
    const file=this.vault.getAbstractFileByPath(path);if(!(file instanceof TFile) || file.path!==path)throw new Error("File is unavailable");
    return file.stat.size;
  }
  async readBinary(path:string):Promise<Uint8Array<ArrayBuffer>>{
    const file=this.vault.getAbstractFileByPath(path);if(!(file instanceof TFile))throw new Error("File is unavailable");
    const size=file.stat.size,mtime=file.stat.mtime;
    if(!Number.isSafeInteger(size) || size<0)throw new AttachmentReadInconsistentError();
    if(size>maxAttachmentBytes)throw new AttachmentTooLargeError();
    const data=await this.vault.readBinary(file);if(file.path!==path)throw new Error("File moved during reading");
    if(this.vault.getAbstractFileByPath(path)!==file)throw new Error("File replaced during reading");
    if(file.stat.size!==size || file.stat.mtime!==mtime)throw new Error("File changed during reading");
    if(data.byteLength>maxAttachmentBytes)throw new AttachmentTooLargeError();
    if(data.byteLength!==size)throw new AttachmentReadInconsistentError();
    return new Uint8Array(data);
  }
  async list():Promise<string[]>{return this.vault.getMarkdownFiles().map(file=>file.path);}
  async textSizeHint(path:string):Promise<number>{
    const file=this.vault.getAbstractFileByPath(path);if(!(file instanceof TFile) || file.path!==path)throw new Error("File is unavailable");
    return file.stat.size;
  }
  async readText(path:string):Promise<string>{
    const file=this.vault.getAbstractFileByPath(path);
    if(!(file instanceof TFile))throw new Error("File is unavailable");
    const size=file.stat.size,mtime=file.stat.mtime;
    const text=await this.vault.read(file);
    if(file.path!==path)throw new Error("File moved during reading");
    if(this.vault.getAbstractFileByPath(path)!==file)throw new Error("File replaced during reading");
    if(file.stat.size!==size || file.stat.mtime!==mtime)throw new Error("File changed during reading");
    return text;
  }
  async processText(path: string, fn: (current:string)=>string): Promise<void> {
    const file = this.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error("File is unavailable");
    await this.vault.process(file,current => {
      if (file.path !== path) throw new Error("File moved during application");
      if (this.vault.getAbstractFileByPath(path)!==file) throw new Error("File replaced during application");
      return fn(current);
    });
  }
}
