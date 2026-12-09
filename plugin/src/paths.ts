const windowsReserved = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

/** Match the replacement behavior of UTF-8 encoding without normalizing or
 * modifying a stored path. Valid supplementary characters remain intact. */
function utf8RoundTrip(path:string):string{
  let pieces:string[]|null=null,last=0;
  for(let i=0;i<path.length;i++){
    const unit=path.charCodeAt(i);
    if(unit>=0xd800 && unit<=0xdbff){
      const next=path.charCodeAt(i+1);
      if(next>=0xdc00 && next<=0xdfff){i++;continue;}
    }else if(unit<0xdc00 || unit>0xdfff)continue;
    if(!pieces)pieces=[];pieces.push(path.slice(last,i),"\ufffd");last=i+1;
  }
  return pieces?(pieces.push(path.slice(last)),pieces.join("")):path;
}

/** Reject paths that cannot safely round-trip across supported platforms. */
export function validatePath(path: string, configDir = ".obsidian"): void {
  if (!path || path.length > 4096 || path.startsWith("/") || path.includes("\\") || path.normalize("NFC") !== path) throw new Error("Invalid path");
  const parts = path.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.length > 255 || /[\u0000-\u001f\u007f<>:"|?*]/u.test(part) || /[. ]$/u.test(part) || windowsReserved.test(part)) throw new Error("Invalid path component");
    if (part.toLowerCase() === ".git" || part.toLowerCase() === configDir.toLowerCase()) throw new Error("Excluded path");
  }
}

/** Original catalog comparison, retained only to read historical records. */
export function legacyCollisionKey(path: string, configDir?: string): string {
  validatePath(path, configDir);
  return path.normalize("NFC").toLowerCase();
}

/** Conservative filesystem comparison. UTF-8 encoders replace isolated
 * surrogates with U+FFFD; compare that representation before any mutation. */
export function collisionKey(path: string, configDir?: string): string {
  validatePath(path,configDir);
  const roundTrip=utf8RoundTrip(path);
  return roundTrip.normalize("NFC").toLowerCase();
}

/** Policy for new destination paths. Historical paths remain readable even if
 * an older client accepted a component that some filesystems cannot create. */
export function validateNewPortablePath(path:string,configDir=".obsidian"):void {
  validatePath(path,configDir);
  // TextEncoder replaces isolated UTF-16 surrogates with U+FFFD. Accepting
  // one for a new path could make a distinct name encode to the same bytes.
  // Keep validatePath permissive so already stored historical names remain
  // readable and can be exported under a safe name.
  if(utf8RoundTrip(path)!==path)throw new Error("Path contains an unpaired surrogate");
  const encoder=new TextEncoder();
  if(path.split("/").some(part=>encoder.encode(part).byteLength>255))throw new Error("Path component exceeds portable UTF-8 byte limit");
  // A relative path at or above the Linux PATH_MAX budget cannot fit even
  // before adding its vault's absolute prefix and terminating NUL.
  if(encoder.encode(path).byteLength>4095)throw new Error("Path exceeds portable UTF-8 byte limit");
}
