import { LocalConflict } from "./apply-markdown.ts";
import type { BinaryVault } from "./indexed-attachment-applier";
import type { AttachmentSource } from "./local-attachment";

/** Signals that the portable adapter cannot safely replace a binary file. */
export class BinaryReviewRequired extends LocalConflict {
  constructor(message:string){super(message);this.name="BinaryReviewRequired";}
}
export class AttachmentReviewPrepared extends LocalConflict {
  readonly copy:string;readonly path:string;readonly queuedCopy:string|undefined;
  constructor(copy:string,path:string,queuedCopy?:string){super("Adjunto remoto preparado para revisión; la sincronización sigue detenida.");this.name="AttachmentReviewPrepared";this.copy=copy;this.path=path;this.queuedCopy=queuedCopy;}
}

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
    const current=await this.source.readBinary(path),expected=current.slice();let next:Uint8Array<ArrayBuffer>;
    try{next=fn(current.slice());}catch(error){if(error instanceof LocalConflict && error.message==="File changed locally")throw new BinaryReviewRequired(error.message);throw error;}
    if(expected.length!==next.length || expected.some((byte,index)=>byte!==next[index]))throw new BinaryReviewRequired("Binary replacement requires explicit review");
  }
}
