import { redeemPairing } from "./transport.ts";
import type { Requester } from "./transport.ts";

export type DeviceLink = {serverUrl:string; vaultId:string; deviceId:string; secretId:string};
export interface SecretStore { setSecret(id:string,value:string):void; getSecret(id:string):string|null }
export interface LinkSettings { get():Promise<DeviceLink|null>; save(link:DeviceLink):Promise<void> }

/** The code and resulting token must never be put in settings or error text. */
export class LinkCoordinator {
  private busy=false;
  private readonly secrets:SecretStore;
  private readonly settings:LinkSettings;
  private readonly request:Requester;
  constructor(secrets:SecretStore,settings:LinkSettings,request:Requester){this.secrets=secrets;this.settings=settings;this.request=request;}

  async link(serverUrl:string,code:string,allowLoopbackHttp=false):Promise<DeviceLink>{
    if(this.busy)throw new Error("A pairing is already in progress");
    this.busy=true;
    try {
      if(await this.settings.get())throw new Error("Device already linked");
      // If the response is lost, the server consumes the code; obtain another.
      const result=await redeemPairing(serverUrl,code,this.request,allowLoopbackHttp);
      const secretId=`jasync-${result.deviceId.replace(/-/g,"")}`;
      if(this.secrets.getSecret(secretId)!==null)throw new Error("Secret identifier already exists; request a new invitation");
      try {
        this.secrets.setSecret(secretId,result.token);
        if(this.secrets.getSecret(secretId)!==result.token)throw new Error("Secret store verification failed");
      } catch { throw new Error("Could not save device credential; request a new invitation"); }
      const link={serverUrl:new URL(serverUrl).toString().replace(/\/$/,""),vaultId:result.vaultId,deviceId:result.deviceId,secretId};
      try { await this.settings.save(link); }
      catch { throw new Error(`Could not save pairing settings; credential remains under ${secretId}`); }
      return link;
    } finally { this.busy=false; }
  }
}
