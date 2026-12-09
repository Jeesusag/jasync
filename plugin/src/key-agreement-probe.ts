/** Local capability probe, not a key distribution protocol. Keys are
 * ephemeral and private keys nonextractable; nothing is persisted or sent. */
export async function probeKeyAgreement(subtle:SubtleCrypto|undefined):Promise<{x25519:boolean;p256:boolean}>{
  const probe=async(algorithm:EcKeyGenParams|Algorithm):Promise<boolean>=>{
    if(!subtle)return false;
    let first:Uint8Array|undefined,second:Uint8Array|undefined;
    try{
      const a=await subtle.generateKey(algorithm,false,["deriveBits"]) as CryptoKeyPair;
      const b=await subtle.generateKey(algorithm,false,["deriveBits"]) as CryptoKeyPair;
      first=new Uint8Array(await subtle.deriveBits({name:algorithm.name,public:b.publicKey},a.privateKey,256));
      second=new Uint8Array(await subtle.deriveBits({name:algorithm.name,public:a.publicKey},b.privateKey,256));
      return first.length===32 && second.length===32 && first.every((value,i)=>value===second![i]);
    }catch{return false;}finally{first?.fill(0);second?.fill(0);}
  };
  return {x25519:await probe({name:"X25519"}),p256:await probe({name:"ECDH",namedCurve:"P-256"})};
}

/** Capability evidence only: signing is not a device identity protocol. */
export async function probeSignatures(subtle:SubtleCrypto|undefined):Promise<{ed25519:boolean;ecdsaP256:boolean}>{
  const probe=async(keyAlgorithm:Algorithm|EcKeyGenParams,signAlgorithm:Algorithm|EcdsaParams):Promise<boolean>=>{
    if(!subtle)return false;
    const message=new Uint8Array([106,97,115,121,110,99,45,112,114,111,98,101]);
    try{
      const keys=await subtle.generateKey(keyAlgorithm,false,["sign","verify"]) as CryptoKeyPair;
      const publicBytes=await subtle.exportKey("spki",keys.publicKey);
      const publicKey=await subtle.importKey("spki",publicBytes,keyAlgorithm,false,["verify"]);
      const signature=await subtle.sign(signAlgorithm,keys.privateKey,message);
      const valid=await subtle.verify(signAlgorithm,publicKey,signature,message);
      message[0]^=1;
      return valid && !await subtle.verify(signAlgorithm,publicKey,signature,message);
    }catch{return false;}finally{message.fill(0);}
  };
  return {ed25519:await probe({name:"Ed25519"},{name:"Ed25519"}),ecdsaP256:await probe({name:"ECDSA",namedCurve:"P-256"},{name:"ECDSA",hash:"SHA-256"})};
}
