/** Parse JSON and reject duplicate decoded object keys at every depth.
 * JSON.parse validates syntax; the bounded walk only checks ambiguity. */
export function parseUniqueJson(text:string):unknown{
  const value:unknown=JSON.parse(text);let i=0;
  const whitespace=()=>{while(i<text.length && (text[i]===" " || text[i]==="\n" || text[i]==="\r" || text[i]==="\t"))i++;};
  const stringEnd=()=>{
    if(text[i++]!=='"')throw new Error("Invalid JSON");
    const special=/["\\]/g;special.lastIndex=i;let start=i,escapes=0;
    for(let match=special.exec(text);match;match=special.exec(text)){
      if(match[0]==='"'){i=special.lastIndex;return;}
      special.lastIndex++;
      if(++escapes===128 && special.lastIndex-start<4096){
        i=special.lastIndex;
        while(i<text.length){const ch=text[i++];if(ch==='"')return;if(ch==="\\")i++;}
        throw new Error("Invalid JSON");
      }
      if(escapes===128){start=special.lastIndex;escapes=0;}
    }
    throw new Error("Invalid JSON");
  };
  const scan=(depth:number):void=>{
    if(depth>64)throw new Error("JSON nesting limit exceeded");whitespace();
    if(text[i]==="{"){
      i++;whitespace();const keys=new Set<string>();
      while(text[i]!=="}"){
        const start=i;stringEnd();if(i-start>16384)throw new Error("JSON key too long");
        const key:unknown=JSON.parse(text.slice(start,i));
        if(typeof key!=="string" || keys.has(key))throw new Error("Duplicate JSON field");keys.add(key);
        whitespace();if(text[i++]!==":")throw new Error("Invalid JSON");scan(depth+1);whitespace();
        if(text[i]===","){i++;whitespace();}else if(text[i]!=="}")throw new Error("Invalid JSON");
      }
      i++;return;
    }
    if(text[i]==="["){
      i++;whitespace();while(text[i]!=="]"){scan(depth+1);whitespace();if(text[i]===","){i++;whitespace();}else if(text[i]!=="]")throw new Error("Invalid JSON");}i++;return;
    }
    if(text[i]==='"'){stringEnd();return;}
    const start=i;while(i<text.length && !/[\s,\]}]/.test(text[i]))i++;
    if(i===start)throw new Error("Invalid JSON");
  };
  scan(0);whitespace();if(i!==text.length)throw new Error("Invalid JSON");return value;
}
