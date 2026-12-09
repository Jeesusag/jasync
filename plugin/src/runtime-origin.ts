/** A UI hint only: custom WebView schemes can serialize request origins differently. */
export function runtimeOriginHint(location:{origin:string;protocol:string;host:string}):string{
  const origin=typeof location.origin==="string"?location.origin:"";
  const protocol=typeof location.protocol==="string"?location.protocol:"";
  const host=typeof location.host==="string"?location.host:"";
  if(/^(app|capacitor|https?):$/.test(protocol) && host && host.length<=253 && !/[\r\n/\\@?#]/.test(host)){
    const candidate=`${protocol}//${host}`;
    if(origin===candidate || origin==="null" || !origin)return candidate;
  }
  return "No disponible o de origen opaco";
}
