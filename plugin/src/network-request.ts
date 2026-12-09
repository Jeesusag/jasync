import type { Requester } from "./transport";
import { NetworkError } from "./retry.ts";

function networkFailure(error:unknown):never{
  if(error instanceof TypeError || (error instanceof DOMException && error.name==="AbortError"))throw new NetworkError();
  throw error;
}

/** Fetch refuses redirects before credentials can be forwarded to another origin. */
export const strictRequester:Requester=async request=>{
  const timeout=request.timeoutMs??120000;
  if(!Number.isSafeInteger(timeout) || timeout<1 || timeout>120000)throw new Error("Invalid request timeout");
  const controller=new AbortController(),timer=globalThis.setTimeout(()=>controller.abort(),timeout);
  try{
    let response:Response;
    try{response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error",credentials:"omit",cache:"no-store",signal:controller.signal});}
    catch(error){networkFailure(error);}
    if(!response.body)return {status:response.status,text:""};
    const reader=response.body.getReader(),decoder=new TextDecoder(),parts:string[]=[],segments:string[]=[];let size=0;
    const append=(value:string)=>{
      if(!value)return;
      parts.push(value);
      if(parts.length===4096){segments.push(parts.join(""));parts.length=0;}
    };
    try{
      while(true){
        let chunk:ReadableStreamReadResult<Uint8Array>;
        try{chunk=await reader.read();}catch(error){networkFailure(error);}
        if(chunk.done)break;size+=chunk.value.byteLength;
        if(size>35_010_000){
          // Some stream implementations do not settle cancellation promptly.
          // Reject immediately; abort also asks fetch to release its transport.
          controller.abort();try{void reader.cancel().catch(()=>undefined);}catch{/* The size error remains authoritative. */}
          throw new Error("Response too large");
        }append(decoder.decode(chunk.value,{stream:true}));
      }
    }finally{reader.releaseLock();}
    append(decoder.decode());if(parts.length)segments.push(parts.join(""));
    return {status:response.status,text:segments.join("")};
  }finally{globalThis.clearTimeout(timer);}
};
