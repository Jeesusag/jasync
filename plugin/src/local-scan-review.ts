/** Recoverable scan failures; never carry paths or file contents into notices. */
export class LocalScanReviewError extends Error {
  readonly reason:"files"|"attachments";
  readonly paths:readonly string[];
  readonly total:number;
  constructor(reason:"files"|"attachments",paths:readonly string[]=[]){
    super(reason==="attachments"?"Missing attachments require review":"Local files require review before synchronization");
    this.name="LocalScanReviewError";this.reason=reason;this.total=paths.length;this.paths=paths.slice(0,100);
  }
}

export function localScanReviewMessage(error:unknown):string|null{
  if(!(error instanceof LocalScanReviewError))return null;
  return error.reason==="attachments"
    ?"Falta un adjunto rastreado. Usa «Mostrar archivos que requieren revisión»; recupera o reconcilia el archivo antes de reintentar y no borres la cola."
    :"Hay archivos locales que necesitan revisión. Usa «Mostrar archivos que requieren revisión» y conserva las versiones y la cola.";
}
