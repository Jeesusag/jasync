/** Conservative decisions only; caller must preserve data and journal writes. */
export type Version = {path: string; digest: string} | null;
export type Decision =
  | {action:"unchanged"}
  | {action:"upload-local"}
  | {action:"apply-remote"}
  | {action:"confirm-remote-delete"}
  | {action:"conflict"; reason:"concurrent-change" | "initial-overlap" | "path-collision"};

function equal(a: Version,b: Version): boolean {
  return a === null ? b === null : b !== null && a.path === b.path && a.digest === b.digest;
}

/**
 * A missing base is distinct from a confirmed absent base. The caller must
 * re-read local bytes before applying, detect path collisions and durably
 * journal all filesystem mutations. This planner never modifies files.
 */
export function plan(base: Version | undefined, local: Version, remote: Version, pathCollision = false): Decision {
  if (pathCollision) return {action:"conflict",reason:"path-collision"};
  if (base === undefined) {
    if (local === null && remote === null) return {action:"unchanged"};
    if (local === null) return {action:"apply-remote"};
    if (remote === null) return {action:"upload-local"};
    if (equal(local,remote)) return {action:"unchanged"};
    return {action:"conflict",reason:"initial-overlap"};
  }
  const localChanged = !equal(base,local), remoteChanged = !equal(base,remote);
  if (!localChanged && !remoteChanged) return {action:"unchanged"};
  if (localChanged && !remoteChanged) return {action:"upload-local"};
  if (!localChanged && remoteChanged) return remote === null ? {action:"confirm-remote-delete"} : {action:"apply-remote"};
  if (equal(local,remote)) return {action:"unchanged"};
  return {action:"conflict",reason:"concurrent-change"};
}
