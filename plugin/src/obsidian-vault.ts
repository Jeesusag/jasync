import { TFile, TFolder, type Vault } from "obsidian";
import type { MarkdownVault } from "./apply-markdown";

/** Adapter is separate so the sync engine can be exercised without Obsidian. */
export class ObsidianMarkdownVault implements MarkdownVault {
  private readonly vault: Vault;
  constructor(vault: Vault) { this.vault = vault; }
  allPaths(): string[] { return this.vault.getAllLoadedFiles().map(file => file.path); }
  async createText(path: string, text: string): Promise<void> {
    const parts=path.split("/");parts.pop();let current="";
    for(const part of parts){
      current=current?`${current}/${part}`:part;
      const existing=this.vault.getAbstractFileByPath(current);
      if(existing && !(existing instanceof TFolder))throw new Error("Destination folder is blocked");
      if(!existing)await this.vault.createFolder(current);
    }
    await this.vault.create(path,text);
  }
  async list():Promise<string[]>{return this.vault.getMarkdownFiles().map(file=>file.path);}
  async readText(path:string):Promise<string>{
    const file=this.vault.getAbstractFileByPath(path);
    if(!(file instanceof TFile))throw new Error("File is unavailable");
    const text=await this.vault.read(file);
    if(file.path!==path)throw new Error("File moved during reading");
    return text;
  }
  async processText(path: string, fn: (current:string)=>string): Promise<void> {
    const file = this.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error("File is unavailable");
    await this.vault.process(file,current => {
      if (file.path !== path) throw new Error("File moved during application");
      return fn(current);
    });
  }
}
