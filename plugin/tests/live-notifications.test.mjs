import test from "node:test";
import assert from "node:assert/strict";
import { LiveNotifications } from "../src/live-notifications.ts";
import { TransportError } from "../src/transport.ts";

class Socket{
  onopen=null;onmessage=null;onerror=null;onclose=null;sent=[];closed=false;
  send(value){this.sent.push(value);}
  close(){this.closed=true;this.onclose?.({});}
}
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
test("sends ticket only inside socket and treats notifications as REST hints",async()=>{
  const sockets=[],urls=[],timers=[];let hints=0;
  const live=new LiveNotifications({eventTicket:async()=>"synthetic-ticket",eventURL:()=>"wss://example.test/events"},url=>{urls.push(url);const socket=new Socket();sockets.push(socket);return socket;},()=>hints++,()=>assert.fail("unexpected fatal"),(fn,delay)=>{timers.push({fn,delay});return timers.length;},()=>{},()=>0.5);
  live.start();await tick();assert.deepEqual(urls,["wss://example.test/events"]);assert.ok(!urls[0].includes("synthetic-ticket"));
  sockets[0].onopen({});assert.deepEqual(sockets[0].sent,[JSON.stringify({ticket:"synthetic-ticket"})]);
  sockets[0].onmessage({data:'{"type":"ready"}'});sockets[0].onmessage({data:'{"type":"changed"}'});assert.equal(hints,2);
  sockets[0].onmessage({data:'{"type":"changed","unexpected":"value"}'});assert.equal(sockets[0].closed,true);assert.equal(timers.length,1);
  live.stop();timers[0].fn();await tick();assert.equal(sockets.length,1);
});
test("revoked ticket request stops reconnection and reports a fatal condition",async()=>{
  let fatal=0,created=0;
  const live=new LiveNotifications({eventTicket:async()=>{throw new TransportError(401);},eventURL:()=>"wss://example.test/events"},()=>{created++;return new Socket();},()=>{},()=>fatal++);
  live.start();await tick();assert.equal(fatal,1);assert.equal(created,0);live.stop();
});
