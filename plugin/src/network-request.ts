import type { Requester } from "./transport";
import { NetworkError } from "./retry.ts";

function networkFailure(error:unknown):never{
  if(error instanceof TypeError || (error instanceof DOMException && error.name==="AbortError"))throw new NetworkError();
  throw error;
}

/** Fetch refuses redirects before credentials can be forwarded to another origin. */
export const strictRequester:Requester=async request=>{
  const controller=new AbortController(),timer=globalThis.setTimeout(()=>controller.abort(),120000);
  try{
    let response:Response;
    try{response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error",credentials:"omit",cache:"no-store",signal:controller.signal});}
    catch(error){networkFailure(error);}
    if(!response.body)return {status:response.status,text:""};
    const reader=response.body.getReader(),parts:Uint8Array[]=[];let size=0;
    try{
      while(true){
        let chunk:ReadableStreamReadResult<Uint8Array>;
        try{chunk=await reader.read();}catch(error){networkFailure(error);}
        if(chunk.done)break;size+=chunk.value.byteLength;
        if(size>35_010_000){await reader.cancel();throw new Error("Response too large");}parts.push(chunk.value);
      }
    }finally{reader.releaseLock();}
    const bytes=new Uint8Array(size);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.byteLength;}
    return {status:response.status,text:new TextDecoder().decode(bytes)};
  }finally{globalThis.clearTimeout(timer);}
};
