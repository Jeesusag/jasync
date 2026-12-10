import { LocalScanReviewError } from "./local-scan-review.ts";

export const maxMarkdownBytes=25*1024*1024;

/** Metadata can reject a read early; it cannot prove that a later read fits. */
export async function checkMarkdownSizeHint(source:{textSizeHint?(path:string):Promise<number>},path:string):Promise<void>{
  if(!source.textSizeHint)return;
  const size=await source.textSizeHint(path);
  if(!Number.isSafeInteger(size) || size<0)throw new Error("Invalid note size metadata");
  if(size>maxMarkdownBytes)throw new LocalScanReviewError("files",[{path,reason:"too-large"}]);
}
