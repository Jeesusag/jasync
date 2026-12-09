import type { DownloadJournal } from "./download";
import type { OperationJournal } from "./queue";
import type { Transport } from "./transport";

export class SyntheticProbeReview extends Error {
  readonly reason:"pending"|"history";
  constructor(reason:"pending"|"history"){
    super(reason==="pending"?"Previous synthetic work requires review":"Existing history requires the regular synchronization cycle");
    this.name="SyntheticProbeReview";this.reason=reason;
  }
}

/** Read-only check; never clear a previous attempt or generate a new one.
 * A concurrent remote write after this check can still stop the probe. */
export async function checkSyntheticProbeReadiness(outgoing:OperationJournal,incoming:DownloadJournal,transport:Pick<Transport,"changes">):Promise<void>{
  if((await outgoing.pending()).length || incoming.snapshot().inflight)throw new SyntheticProbeReview("pending");
  if((await transport.changes(incoming.snapshot().cursor)).length)throw new SyntheticProbeReview("history");
}
