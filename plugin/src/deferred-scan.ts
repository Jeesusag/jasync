import type { ScanResult } from "./scan";

/** A single observed rename can explain a one-file spelling mismatch. Other
 * collisions never carry trackedPath and must remain blocked for review. */
export function filterDeferredScanCollisions(blocked:ScanResult["blocked"],moves:readonly {from:string;to:string}[]):ScanResult["blocked"]{
  return blocked.filter(issue=>{
    if(issue.reason!=="path-collision" || issue.trackedPath===undefined)return true;
    const related=moves.filter(move=>move.to===issue.path || move.from===issue.trackedPath);
    return !related.length || related.some(move=>move.to!==issue.path || move.from!==issue.trackedPath);
  });
}
