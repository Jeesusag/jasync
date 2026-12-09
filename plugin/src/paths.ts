const windowsReserved = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

/** Reject paths that cannot safely round-trip across supported platforms. */
export function validatePath(path: string, configDir = ".obsidian"): void {
  if (!path || path.length > 4096 || path.startsWith("/") || path.includes("\\") || path.normalize("NFC") !== path) throw new Error("Invalid path");
  const parts = path.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.length > 255 || /[\u0000-\u001f\u007f<>:"|?*]/u.test(part) || /[. ]$/u.test(part) || windowsReserved.test(part)) throw new Error("Invalid path component");
    if (part.toLowerCase() === ".git" || part.toLowerCase() === configDir.toLowerCase()) throw new Error("Excluded path");
  }
}

/** Caller must compare this key against the entire destination index. */
export function collisionKey(path: string, configDir?: string): string {
  validatePath(path, configDir);
  return path.normalize("NFC").toLowerCase();
}

/** Policy for new destination paths. Historical paths remain readable even if
 * an older client accepted a component that some filesystems cannot create. */
export function validateNewPortablePath(path:string,configDir=".obsidian"):void {
  validatePath(path,configDir);
  const encoder=new TextEncoder();
  if(path.split("/").some(part=>encoder.encode(part).byteLength>255))throw new Error("Path component exceeds portable UTF-8 byte limit");
}
