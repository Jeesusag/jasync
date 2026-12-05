import { LocalConflict } from "./apply-markdown.ts";
import type { BinaryVault } from "./indexed-attachment-applier";
import type { AttachmentSource } from "./local-attachment";

/**
 * A portable adapter that supports creation and replay without ever replacing
 * an existing binary. A replacement requires a stronger platform capability
 * or explicit conflict handling; split read/write is not compare-and-swap.
 */
export class GuardedBinaryVault implements BinaryVault {
  private readonly source:AttachmentSource;private readonly target:Pick<BinaryVault,"allPaths"|"createBinary">;
  constructor(source:AttachmentSource,target:Pick<BinaryVault,"allPaths"|"createBinary">){this.source=source;this.target=target;}
  allPaths():string[]{return this.target.allPaths();}
  createBinary(path:string,bytes:Uint8Array<ArrayBuffer>):Promise<void>{return this.target.createBinary(path,bytes);}
  async processBinary(path:string,fn:(bytes:Uint8Array<ArrayBuffer>)=>Uint8Array<ArrayBuffer>):Promise<void>{
    const current=await this.source.readBinary(path),expected=current.slice(),next=fn(current.slice());
    if(expected.length!==next.length || expected.some((byte,index)=>byte!==next[index]))throw new LocalConflict("Binary replacement requires explicit review");
  }
}
