/** Parse the flat, scalar JSON objects used by revision payloads. JSON.parse
 * checks grammar; this pass detects duplicate decoded keys, including escapes.
 * Nested values are not part of these payload formats. */
export function parseFlatJson(text:string):unknown{
  const value:unknown=JSON.parse(text);
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid revision payload");
  let i=0;const whitespace=()=>{while(i<text.length && (text[i]===" " || text[i]==="\n" || text[i]==="\r" || text[i]==="\t"))i++;};
  const stringEnd=()=>{
    if(text[i++]!=='"')throw new Error("Invalid revision payload");
    // Skip ordinary text in native regexp code; large attachments can contain
    // tens of megabytes without an escape. JSON.parse already checked grammar.
    const special=/["\\]/g;special.lastIndex=i;let windowStart=i,escapes=0;
    for(let match=special.exec(text);match;match=special.exec(text)){
      if(match[0]==='"'){i=special.lastIndex;return;}
      special.lastIndex++;
      if(++escapes===128){
        if(special.lastIndex-windowStart<4096){
          i=special.lastIndex;
          while(i<text.length){const ch=text[i++];if(ch==='"')return;if(ch==="\\")i++;}
          throw new Error("Invalid revision payload");
        }
        windowStart=special.lastIndex;escapes=0;
      }
    }
    throw new Error("Invalid revision payload");
  };
  whitespace();if(text[i++]!=="{")throw new Error("Invalid revision payload");whitespace();
  const keys=new Set<string>();
  while(text[i]!=="}"){
    const start=i;stringEnd();const key:unknown=JSON.parse(text.slice(start,i));
    if(typeof key!=="string" || keys.has(key))throw new Error("Duplicate revision field");keys.add(key);
    whitespace();if(text[i++]!==":")throw new Error("Invalid revision payload");whitespace();
    if(text[i]==='"')stringEnd();
    else{const startValue=i;while(i<text.length && text[i]!=="," && text[i]!=="}" && text[i]!==" " && text[i]!=="\n" && text[i]!=="\r" && text[i]!=="\t")i++;if(i===startValue || text[startValue]==="{" || text[startValue]==="[")throw new Error("Invalid revision payload");}
    whitespace();if(text[i]===","){i++;whitespace();}else if(text[i]!=="}")throw new Error("Invalid revision payload");
  }
  return value;
}
