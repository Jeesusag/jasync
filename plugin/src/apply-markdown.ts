import { collisionKey, validatePath } from "./paths.ts";
import { excludedPath } from "./scan.ts";

export class LocalConflict extends Error {
  constructor(message: string) { super(message); this.name = "LocalConflict"; }
}

/** processText must atomically compare and update using the supplied callback. */
export interface MarkdownVault {
  allPaths(): string[];
  createText(path: string, text: string): Promise<void>;
  processText(path: string, fn: (current: string) => string): Promise<void>;
}

/**
 * Applies one authenticated Markdown payload after the caller has journaled
 * its intention. Does not manage cursors, renames, deletion, binary files,
 * parent directories, collision copies or recovery; those remain required.
 */
export function assertSafeMarkdownPath(vault: MarkdownVault, path: string, configDir = ".obsidian"): void {
  validatePath(path,configDir);
  if (excludedPath(path,configDir)) throw new Error("Path is excluded");
  if (!path.toLowerCase().endsWith(".md")) throw new Error("Only Markdown is supported");
  const parts = path.split("/");
  const targets = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  const keys = new Map(targets.map(target => [collisionKey(target,configDir), target]));
  for (const existing of vault.allPaths()) {
    // Ignore excluded paths; the target itself has already been validated.
    let candidate: string;
    // A filesystem can return decomposed Unicode even when the incoming path
    // is NFC. Compare its normalized form before deciding it is irrelevant.
    try { candidate = collisionKey(existing.normalize("NFC"),configDir); } catch { continue; }
    const target = keys.get(candidate);
    if (target !== undefined && existing !== target) throw new LocalConflict("Path collision");
  }
}

export async function applyMarkdown(vault: MarkdownVault, path: string, base: string | null, remote: string, configDir = ".obsidian"): Promise<void> {
  assertSafeMarkdownPath(vault,path,configDir);
  if (new TextEncoder().encode(remote).byteLength > 25*1024*1024) throw new Error("File exceeds size limit");
  if (base === null) {
    if (vault.allPaths().includes(path)) throw new LocalConflict("File already exists");
    // createText must fail rather than overwrite if a file appears meanwhile.
    await vault.createText(path,remote);
    return;
  }
  await vault.processText(path,current => {
    // A previously applied change may be replayed after a failed cursor write.
    if (current === remote) return current;
    if (current !== base) throw new LocalConflict("File changed locally");
    return remote;
  });
}
