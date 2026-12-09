/** Test a UTF-8 size limit without allocating a full encoded copy of a note. */
export function exceedsUtf8Limit(text:string,limit:number):boolean{
  if(!Number.isSafeInteger(limit) || limit<0)throw new Error("Invalid UTF-8 limit");
  // UTF-8 uses at least one byte per UTF-16 code unit, including surrogate pairs.
  if(text.length>limit)return true;
  const encoder=new TextEncoder();let bytes=0;
  for(let start=0;start<text.length;){
    let end=Math.min(start+4096,text.length);
    // Do not split a valid surrogate pair: encoding each half separately would
    // count two replacement characters instead of the four-byte code point.
    if(end<text.length && text.charCodeAt(end-1)>=0xd800 && text.charCodeAt(end-1)<=0xdbff && text.charCodeAt(end)>=0xdc00 && text.charCodeAt(end)<=0xdfff)end++;
    bytes+=encoder.encode(text.slice(start,end)).byteLength;
    if(bytes>limit)return true;
    start=end;
  }
  return false;
}
