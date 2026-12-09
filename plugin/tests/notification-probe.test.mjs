import test from "node:test";
import assert from "node:assert/strict";
import { probeNotifications } from "../src/notification-probe.ts";

class Socket{
  onopen=null;onmessage=null;onerror=null;onclose=null;sent=[];closed=false;
  send(value){this.sent.push(value);}
  close(){this.closed=true;this.onclose?.({});}
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test("notification probe confirms ready after sending a ticket inside WSS",async()=>{
  const socket=new Socket(),urls=[],transport={eventTicket:async()=>"synthetic-ticket",eventURL:()=>"wss://example.test/events"};
  const probe=probeNotifications(transport,url=>{urls.push(url);return socket;},()=>true,1000);await tick();
  socket.onopen({});assert.deepEqual(socket.sent,['{"ticket":"synthetic-ticket"}']);assert.equal(urls[0].includes("synthetic-ticket"),false);
  socket.onmessage({data:'{"type":"ready"}'});await probe;assert.equal(socket.closed,true);assert.equal(socket.onmessage,null);
});
test("notification probe rejects invalid messages and never includes ticket or error details",async()=>{
  for(const message of ['{"type":"changed"}','{"type":"ready","type":"ready"}']){
    const socket=new Socket(),probe=probeNotifications({eventTicket:async()=>"synthetic-ticket",eventURL:()=>"wss://example.test/events"},()=>socket,()=>true,1000);await tick();
    socket.onopen({});socket.onmessage({data:message});await assert.rejects(probe,error=>!error.message.includes("synthetic-ticket"));assert.equal(socket.closed,true);
  }
  await assert.rejects(probeNotifications({eventTicket:async()=>{throw new Error("synthetic-secret");},eventURL:()=>""},()=>new Socket(),()=>true,1000),error=>!error.message.includes("synthetic-secret"));
});
test("notification probe never sends after timeout or a closed session",async()=>{
  let requests=0;
  await assert.rejects(probeNotifications({eventTicket:async()=>{requests++;return "synthetic-ticket";},eventURL:()=>"wss://example.test/events"},()=>new Socket(),()=>false,1000));
  assert.equal(requests,0);
  let release,created=0;const ticket=new Promise(resolve=>{release=resolve;});
  await assert.rejects(probeNotifications({eventTicket:()=>ticket,eventURL:()=>"wss://example.test/events"},()=>{created++;return new Socket();},()=>true,10));
  release("synthetic-ticket");await tick();assert.equal(created,0);
  let active=true;const socket=new Socket(),probe=probeNotifications({eventTicket:async()=>"synthetic-ticket",eventURL:()=>"wss://example.test/events"},()=>socket,()=>active,1000);await tick();
  active=false;socket.onopen({});await assert.rejects(probe);assert.deepEqual(socket.sent,[]);assert.equal(socket.closed,true);
});
