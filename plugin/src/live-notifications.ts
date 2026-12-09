import { TransportError } from "./transport.ts";

export interface NotificationSocket {
  onopen:((event:Event)=>unknown)|null;
  onmessage:((event:MessageEvent)=>unknown)|null;
  onerror:((event:Event)=>unknown)|null;
  onclose:((event:CloseEvent)=>unknown)|null;
  send(data:string):void;
  close(code?:number,reason?:string):void;
}
export interface NotificationTransport { eventTicket():Promise<string>;eventURL():string }

/** WebSocket hints never replace REST reconciliation and carry no file data. */
export class LiveNotifications {
  private running=false;private generation=0;private failures=0;private socket:NotificationSocket|null=null;private timer:number|null=null;private retryGeneration=0;private handshakeTimer:number|null=null;private handshakeGeneration=0;private idleTimer:number|null=null;private idleGeneration=0;
  private readonly transport:NotificationTransport;private readonly create:(url:string)=>NotificationSocket;
  private readonly hint:()=>void;private readonly fatal:()=>void;
  private readonly setTimer:(fn:()=>void,delay:number)=>number;private readonly clearTimer:(id:number)=>void;private readonly random:()=>number;
  constructor(transport:NotificationTransport,create:(url:string)=>NotificationSocket,hint:()=>void,fatal:()=>void,
    setTimer:(fn:()=>void,delay:number)=>number=(fn,delay)=>window.setTimeout(fn,delay),clearTimer:(id:number)=>void=id=>window.clearTimeout(id),random:()=>number=Math.random){
    this.transport=transport;this.create=create;this.hint=hint;this.fatal=fatal;this.setTimer=setTimer;this.clearTimer=clearTimer;this.random=random;
  }
  start():void{if(this.running)return;this.running=true;this.failures=0;void this.connect(++this.generation);}
  stop():void{
    this.running=false;this.generation++;this.retryGeneration++;
    if(this.timer!==null){this.clearTimer(this.timer);this.timer=null;}
    this.clearHandshake();
    this.clearIdle();
    const socket=this.socket;this.socket=null;
    if(socket){socket.onopen=null;socket.onmessage=null;socket.onerror=null;socket.onclose=null;try{socket.close();}catch{/* Already closed. */}}
  }
  private clearHandshake():void{this.handshakeGeneration++;if(this.handshakeTimer!==null){this.clearTimer(this.handshakeTimer);this.handshakeTimer=null;}}
  private clearIdle():void{this.idleGeneration++;if(this.idleTimer!==null){this.clearTimer(this.idleTimer);this.idleTimer=null;}}
  private retry(generation:number):void{
    if(!this.running || generation!==this.generation || this.timer!==null || this.socket!==null)return;
    const base=Math.min(60000,1000*2**Math.min(this.failures++,6));
    const delay=Math.round(base*(0.75+0.5*this.random()));
    const retryGeneration=++this.retryGeneration,timer=this.setTimer(()=>{
      if(!this.running || generation!==this.generation || this.retryGeneration!==retryGeneration || this.timer!==timer)return;
      this.timer=null;void this.connect(generation);
    },delay);this.timer=timer;
  }
  private async connect(generation:number):Promise<void>{
    if(!this.running || generation!==this.generation)return;
    try{
      let ticket:string|null=await this.transport.eventTicket();
      if(!this.running || generation!==this.generation)return;
      const socket=this.create(this.transport.eventURL());this.socket=socket;
      const retire=(code?:number,reason?:string)=>{
        ticket=null;if(this.socket!==socket)return;
        this.clearHandshake();this.clearIdle();this.socket=null;
        try{socket.close(code,reason);}catch{/* Retry even if close fails. */}
        this.retry(generation);
      };
      let ready=false;
      const armIdle=()=>{
        this.clearIdle();const idleGeneration=this.idleGeneration,timer=this.setTimer(()=>{
          if(this.idleGeneration!==idleGeneration || this.idleTimer!==timer)return;
          this.idleTimer=null;if(this.running && generation===this.generation && this.socket===socket)retire();
        },300000);this.idleTimer=timer;
      };
      const handshakeGeneration=++this.handshakeGeneration,timer=this.setTimer(()=>{
        if(this.handshakeGeneration!==handshakeGeneration || this.handshakeTimer!==timer)return;
        this.handshakeTimer=null;
        if(this.running && generation===this.generation && this.socket===socket){
          retire();
        }
      },10000);
      this.handshakeTimer=timer;
      socket.onopen=()=>{
        if(!this.running || generation!==this.generation || this.socket!==socket || ticket===null){socket.close();return;}
        try{socket.send(JSON.stringify({ticket}));ticket=null;}catch{retire();}
      };
      socket.onmessage=event=>{
        if(!this.running || generation!==this.generation || this.socket!==socket)return;
        if(typeof event.data!=="string" || event.data.length>128){retire(1008,"invalid notification");return;}
        let value:unknown;try{value=JSON.parse(event.data);}catch{retire(1008,"invalid notification");return;}
        if(!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).join(",")!=="type" || !["ready","changed"].includes((value as {type?:string}).type??"")){retire(1008,"invalid notification");return;}
        if((value as {type:string}).type==="ready"){this.clearHandshake();this.failures=0;ready=true;}
        if(ready)armIdle();
        this.hint();
      };
      socket.onerror=()=>retire();
      socket.onclose=()=>{ticket=null;if(this.socket!==socket)return;this.clearHandshake();this.clearIdle();this.socket=null;this.retry(generation);};
    }catch(error){
      if(!this.running || generation!==this.generation)return;
      if(error instanceof TransportError && (error.status===401 || error.status===403)){this.stop();this.fatal();return;}
      this.retry(generation);
    }
  }
}
