import { parseFlatJson } from "./flat-json.ts";
import type { NotificationSocket,NotificationTransport } from "./live-notifications";

/** Test a single authenticated notification session without logging its ticket.
 * A timeout covers both ticket retrieval and socket setup. Late responses must
 * never open a socket or send a ticket after the result has been reported. */
export function probeNotifications(transport:NotificationTransport,create:(url:string)=>NotificationSocket,isActive:()=>boolean,timeoutMs=10000):Promise<void>{
  if(!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>60000)return Promise.reject(new Error("Invalid probe timeout"));
  return new Promise((resolve,reject)=>{
    let done=false,socket:NotificationSocket|null=null,sent=false;
    const active=()=>{try{return isActive();}catch{return false;}};
    const finish=(success:boolean)=>{
      if(done)return;done=true;clearTimeout(timer);
      const current=socket;socket=null;
      if(current){current.onopen=null;current.onmessage=null;current.onerror=null;current.onclose=null;try{current.close();}catch{/* Already closed. */}}
      if(success)resolve();else reject(new Error("Notification probe failed"));
    };
    const timer=setTimeout(()=>finish(false),timeoutMs);
    void (async()=>{
      if(!active())return finish(false);
      let ticket:string|null=await transport.eventTicket();
      if(done)return;if(!active())return finish(false);
      socket=create(transport.eventURL());const current=socket;
      current.onopen=()=>{
        if(done || !active() || sent || ticket===null)return finish(false);
        try{current.send(JSON.stringify({ticket}));sent=true;ticket=null;}catch{ticket=null;finish(false);}
      };
      current.onmessage=event=>{
        if(done || !active() || !sent || typeof event.data!=="string" || event.data.length>128)return finish(false);
        try{
          const value:unknown=parseFlatJson(event.data);
          if(!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).join(",")!=="type" || (value as {type?:unknown}).type!=="ready")return finish(false);
          finish(true);
        }catch{finish(false);}
      };
      current.onerror=()=>finish(false);current.onclose=()=>finish(false);
    })().catch(()=>finish(false));
  });
}
