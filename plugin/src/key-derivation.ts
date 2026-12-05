const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const encoder=new TextEncoder();

/** Import a random vault master as a non-extractable HKDF root. */
export async function importVaultRoot(master:Uint8Array<ArrayBuffer>):Promise<CryptoKey>{
  if(master.byteLength!==32)throw new Error("Invalid vault master key");
  return crypto.subtle.importKey("raw",master,"HKDF",false,["deriveKey"]);
}

/** Domain- and device-separated keys; receivers derive the writer's content key. */
export async function deriveDeviceKey(root:CryptoKey,vaultId:string,deviceId:string,purpose:"content"|"index"|"intent"|"catalog"):Promise<CryptoKey>{
  if(root.type!=="secret" || root.algorithm.name!=="HKDF" || !uuid.test(vaultId) || !uuid.test(deviceId) || (purpose!=="content" && purpose!=="index" && purpose!=="intent" && purpose!=="catalog"))throw new Error("Invalid key derivation context");
  return crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt:encoder.encode("jasync-hkdf-v1"),info:encoder.encode(JSON.stringify([`jasync-${purpose}`,1,vaultId,deviceId]))},root,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
}
