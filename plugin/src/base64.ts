/** Validate canonical padded standard base64 without recursive regex matching. */
export function isCanonicalBase64(value:string):boolean{
  if(value.length===0 || value.length%4!==0)return false;
  let padding=0;
  if(value.endsWith("=="))padding=2;else if(value.endsWith("="))padding=1;
  const end=value.length-padding;
  let last=0;
  for(let i=0;i<end;i++){
    const code=value.charCodeAt(i);
    if(code>=65 && code<=90)last=code-65;
    else if(code>=97 && code<=122)last=code-97+26;
    else if(code>=48 && code<=57)last=code-48+52;
    else if(code===43)last=62;
    else if(code===47)last=63;
    else return false;
  }
  // RFC 4648 canonical encoding requires unused low-order bits to be zero.
  return padding===0 || (padding===1 ? (last&3)===0 : (last&15)===0);
}

/** Validate long canonical strings without monopolizing the event loop. */
export async function isCanonicalBase64Async(value:string):Promise<boolean>{
  if(value.length===0 || value.length%4!==0)return false;
  const chunk=65536;let nextYield=1048576;
  for(let start=0;start<value.length;start+=chunk){
    const part=value.slice(start,start+chunk);
    if(start+chunk<value.length && part.includes("="))return false;
    if(!isCanonicalBase64(part))return false;
    if(start+chunk<value.length && start+chunk>=nextYield){nextYield=start+chunk+1048576;await new Promise<void>(resolve=>setTimeout(resolve,0));}
  }
  return true;
}

/** Encode in 3-byte-aligned chunks on platforms without native toBase64. */
export function encodeBase64(bytes:Uint8Array):string{
  const native=(bytes as Uint8Array & {toBase64?:()=>string}).toBase64;
  if(typeof native==="function")return native.call(bytes);
  const chunk=3*8192;let encoded="";
  for(let i=0;i<bytes.length;i+=chunk)encoded+=btoa(String.fromCharCode(...bytes.subarray(i,i+chunk)));
  return encoded;
}

/** Compare the exact canonical encoding without allocating a second full-size
 * base64 string. Chunks end on three-byte boundaries except for the last. */
export function equalsBase64(bytes:Uint8Array,value:string):boolean{
  if(value.length!==Math.ceil(bytes.length/3)*4)return false;
  const chunk=3*8192;
  for(let start=0;start<bytes.length;start+=chunk){
    const part=encodeBase64(bytes.subarray(start,Math.min(start+chunk,bytes.length)));
    const offset=start/3*4;
    if(value.slice(offset,offset+part.length)!==part)return false;
  }
  return true;
}

/** Decode canonical base64 without constructing one large binary string. */
export function decodeBase64(value:string,maxBytes:number,allowEmpty=false):Uint8Array<ArrayBuffer>{
  if(!Number.isSafeInteger(maxBytes) || maxBytes<0 || (value==="" && !allowEmpty))throw new Error("Invalid base64");
  if(value==="")return new Uint8Array();
  if(value.length>Math.ceil(maxBytes/3)*4 || !isCanonicalBase64(value))throw new Error("Invalid base64");
  const padding=value.endsWith("==")?2:value.endsWith("=")?1:0,size=value.length/4*3-padding;
  if(size>maxBytes)throw new Error("Invalid base64");
  const native=(Uint8Array as typeof Uint8Array & {fromBase64?:(input:string)=>Uint8Array<ArrayBuffer>}).fromBase64;
  if(typeof native==="function")return native.call(Uint8Array,value);
  const result=new Uint8Array(size),chunk=32768;let offset=0;
  for(let i=0;i<value.length;i+=chunk){
    const raw=atob(value.slice(i,i+chunk));
    for(let j=0;j<raw.length;j++)result[offset++]=raw.charCodeAt(j);
  }
  return result;
}

/** Decode large immutable strings in bounded chunks, yielding between chunks. */
export async function decodeBase64Async(value:string,maxBytes:number,allowEmpty=false):Promise<Uint8Array<ArrayBuffer>>{
  if(!Number.isSafeInteger(maxBytes) || maxBytes<0 || (value==="" && !allowEmpty))throw new Error("Invalid base64");
  if(value==="")return new Uint8Array();
  if(value.length%4!==0 || value.length>Math.ceil(maxBytes/3)*4)throw new Error("Invalid base64");
  const padding=value.endsWith("==")?2:value.endsWith("=")?1:0,size=value.length/4*3-padding;
  if(size>maxBytes)throw new Error("Invalid base64");
  const result=new Uint8Array(size),chunk=32768;let offset=0,complete=false;
  try{
    for(let start=0;start<value.length;start+=chunk){
      const part=value.slice(start,start+chunk);
      if(start+chunk<value.length && part.includes("="))throw new Error("Invalid base64");
      const decoded=decodeBase64(part,chunk/4*3);
      try{result.set(decoded,offset);offset+=decoded.length;}finally{decoded.fill(0);}
      if(start+chunk<value.length && (start+chunk)%1048576===0)await new Promise<void>(resolve=>setTimeout(resolve,0));
    }
    if(offset!==size)throw new Error("Invalid base64");complete=true;return result;
  }finally{if(!complete)result.fill(0);}
}
