import { sha256 } from "@noble/hashes/sha2.js";
import { encodeBase64 } from "./base64.ts";

/** Compact in-memory comparison evidence. JSON encoding preserves distinct
 * unpaired UTF-16 surrogates, unlike encoding the raw string as UTF-8. */
export async function pathBaseFingerprint(content:string):Promise<string>{
  const hash=sha256.create(),encoder=new TextEncoder(),chunk=65536;
  hash.update(encoder.encode('["jasync-path-base",1,"'));let nextYield=1048576;
  for(let start=0;start<content.length;){
    let end=Math.min(start+chunk,content.length);
    if(end<content.length && content.charCodeAt(end-1)>=0xd800 && content.charCodeAt(end-1)<=0xdbff && content.charCodeAt(end)>=0xdc00 && content.charCodeAt(end)<=0xdfff)end--;
    hash.update(encoder.encode(JSON.stringify(content.slice(start,end)).slice(1,-1)));start=end;
    if(start<content.length && start>=nextYield){nextYield=start+1048576;await new Promise<void>(resolve=>setTimeout(resolve,0));}
  }
  hash.update(encoder.encode('"]'));return encodeBase64(hash.digest());
}
