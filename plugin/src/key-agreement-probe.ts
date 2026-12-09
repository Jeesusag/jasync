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
