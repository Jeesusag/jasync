import { QuotaError,TransportError } from "./transport.ts";

/** Only errors identified at the network boundary are retried as offline. */
export class NetworkError extends Error{
  constructor(){super("Network request failed");this.name="NetworkError";}
}

/** Retry transient connectivity failures; conflicts and local failures need review. */
export function retryableSyncError(error:unknown):boolean{
  if(error instanceof QuotaError)return false;
  return error instanceof NetworkError ||
    (error instanceof TransportError && (error.status===429 || error.status>=500));
}

/** Fetch does not distinguish network, certificate, CORS and redirect errors. */
export function syncFailureStatus(error:unknown):string{
  if(error instanceof NetworkError)return "Conexión fallida: revisa red, TLS o CORS";
  if(retryableSyncError(error))return "Servidor temporalmente no disponible";
  return "Requiere atención";
}
