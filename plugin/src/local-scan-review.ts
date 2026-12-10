/** Recoverable scan failures; never carry paths or file contents into notices. */
export type LocalScanIssue={path:string;reason:string};

/** Explanations describe observations only; none authorize deleting a file. */
export function localScanIssueLabel(reason:string):string{
  const labels:Record<string,string>={
    missing:"Archivo rastreado no encontrado",
    excluded:"Ruta excluida de la sincronización",
    "invalid-path":"Ruta incompatible con los sistemas admitidos",
    "path-collision":"Posible colisión de rutas",
    "base-unavailable":"Base local ausente o incompatible",
    "deleted-local-file":"El archivo reapareció después de registrarse como borrado",
    "too-large":"Archivo superior al límite permitido",
    "inconsistent-read":"Lectura incompleta o tamaño no confirmado; revisa el archivo y vuelve a intentar",
    "read-or-index-failure":"No se pudo leer el archivo o su estado local",
    "unsupported-type":"Tipo de archivo no admitido en este ciclo"
  };
  return Object.prototype.hasOwnProperty.call(labels,reason)?labels[reason]:"Revisión necesaria";
}

export class LocalScanReviewError extends Error {
  readonly reason:"files"|"attachments";
  readonly issues:readonly Readonly<LocalScanIssue>[];
  readonly total:number;
  constructor(reason:"files"|"attachments",issues:readonly LocalScanIssue[]=[]){
    super(reason==="attachments"?(issues.every(item=>item.reason==="missing")?"Missing attachments require review":"Attachments require review"):"Local files require review before synchronization");
    this.name="LocalScanReviewError";this.reason=reason;this.total=issues.length;this.issues=issues.slice(0,100).map(item=>({...item}));
  }
}

export function localScanReviewMessage(error:unknown):string|null{
  if(!(error instanceof LocalScanReviewError))return null;
  return error.reason==="attachments"
    ?"Hay adjuntos que necesitan revisión. Usa «Mostrar archivos que requieren revisión» y conserva las versiones y la cola."
    :"Hay archivos locales que necesitan revisión. Usa «Mostrar archivos que requieren revisión» y conserva las versiones y la cola.";
}
