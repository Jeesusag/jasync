/** Recoverable scan failures; never carry paths or file contents into notices. */
export class LocalScanReviewError extends Error {
  readonly reason:"files"|"attachments";
  constructor(reason:"files"|"attachments"){
    super(reason==="attachments"?"Missing attachments require review":"Local files require review before synchronization");
    this.name="LocalScanReviewError";this.reason=reason;
  }
}

export function localScanReviewMessage(error:unknown):string|null{
  if(!(error instanceof LocalScanReviewError))return null;
  return error.reason==="attachments"
    ?"Falta un adjunto rastreado. Revisa la bóveda y recupera o reconcilia el archivo antes de reintentar; no borres la cola."
    :"Hay archivos locales que necesitan revisión. Comprueba rutas, archivos ausentes y posibles colisiones antes de reintentar; conserva las versiones y la cola.";
}
