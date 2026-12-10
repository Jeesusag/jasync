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
  const controller=new AbortController();let expired=false,activeReader:ReadableStreamDefaultReader<Uint8Array>|null=null;
  const cancel=(stream:{cancel():Promise<void>})=>{try{void stream.cancel().catch(()=>undefined);}catch{/* Best effort only. */}};
  let timer:ReturnType<typeof globalThis.setTimeout>;
  const deadline=new Promise<never>((_resolve,reject)=>{timer=globalThis.setTimeout(()=>{
    expired=true;controller.abort();if(activeReader)cancel(activeReader);reject(new NetworkError());
  },timeout);});
  const perform=async()=>{
    let response:Response;
    try{response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error",credentials:"omit",cache:"no-store",signal:controller.signal});}
    catch(error){networkFailure(error);}
    if(expired){if(response.body)cancel(response.body);throw new NetworkError();}
    const header=response.status===429?response.headers?.get("Retry-After"):null;
    const parsed=typeof header==="string" && /^[0-9]{1,4}$/.test(header)?Number(header):0;
    const retryAfterSeconds=parsed>=1 && parsed<=3600?parsed:undefined;
    if(!response.body)return {status:response.status,text:"",...(retryAfterSeconds?{retryAfterSeconds}:{})};
    const reader=response.body.getReader(),decoder=new TextDecoder(),parts:string[]=[],segments:string[]=[];let size=0;
    activeReader=reader;
    const append=(value:string)=>{
      if(!value)return;
      parts.push(value);
      if(parts.length===4096){segments.push(parts.join(""));parts.length=0;}
    };
    try{
      while(true){
        let chunk:ReadableStreamReadResult<Uint8Array>;
        try{chunk=await reader.read();}catch(error){networkFailure(error);}
        if(expired)throw new NetworkError();
        if(chunk.done)break;size+=chunk.value.byteLength;
        if(size>35_010_000){
          // Some stream implementations do not settle cancellation promptly.
          // Reject immediately; abort also asks fetch to release its transport.
          controller.abort();cancel(reader);
          throw new Error("Response too large");
        }append(decoder.decode(chunk.value,{stream:true}));
      }
    }finally{activeReader=null;reader.releaseLock();}
    append(decoder.decode());if(parts.length)segments.push(parts.join(""));
    return {status:response.status,text:segments.join(""),...(retryAfterSeconds?{retryAfterSeconds}:{})};
  };
  try{return await Promise.race([perform(),deadline]);}finally{globalThis.clearTimeout(timer!);}
};
