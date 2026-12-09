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
  const sockets=[],urls=[],timers=new Map();let hints=0,next=0,tickets=0;
  const live=new LiveNotifications({eventTicket:async()=>{tickets++;return "synthetic-ticket";},eventURL:()=>"wss://example.test/events"},url=>{urls.push(url);const socket=new Socket();sockets.push(socket);return socket;},()=>hints++,()=>assert.fail("unexpected fatal"),(fn,delay)=>{const id=++next;timers.set(id,{fn,delay});return id;},id=>timers.delete(id),()=>0.5);
  live.start();await tick();assert.deepEqual(urls,["wss://example.test/events"]);assert.ok(!urls[0].includes("synthetic-ticket"));
  sockets[0].onopen({});assert.deepEqual(sockets[0].sent,[JSON.stringify({ticket:"synthetic-ticket"})]);
  sockets[0].onmessage({data:'{"type":"ready"}'});sockets[0].onmessage({data:'{"type":"changed"}'});assert.equal(hints,2);
  sockets[0].onmessage({data:'{"type":"changed","unexpected":"value"}'});assert.equal(sockets[0].closed,true);assert.equal(timers.size,1);
  const retry=[...timers.values()][0].fn;live.stop();retry();await tick();assert.equal(sockets.length,1);assert.equal(tickets,1);
});
test("a stalled handshake closes and retries without reviving stale timers",async()=>{
  const sockets=[],callbacks=[],cleared=[];let id=0;
  const live=new LiveNotifications({eventTicket:async()=>"synthetic-ticket",eventURL:()=>"wss://example.test/events"},()=>{const socket=new Socket();sockets.push(socket);return socket;},()=>{},()=>assert.fail("unexpected fatal"),(fn,delay)=>{callbacks.push({fn,delay});return ++id;},timer=>cleared.push(timer),()=>0.5);
  live.start();await tick();assert.equal(callbacks[0].delay,10000);sockets[0].onopen({});callbacks[0].fn();
  assert.equal(sockets[0].closed,true);assert.equal(callbacks[1].delay,1000);
  callbacks[1].fn();await tick();assert.equal(sockets.length,2);assert.equal(callbacks[2].delay,10000);
  callbacks[0].fn();assert.equal(sockets[1].closed,false);
  sockets[0].onclose({});assert.equal(callbacks.length,3);
  sockets[1].onopen({});sockets[1].onmessage({data:'{"type":"ready"}'});assert.ok(cleared.includes(3));
  callbacks[2].fn();assert.equal(sockets[1].closed,false);live.stop();
});
test("revoked ticket request stops reconnection and reports a fatal condition",async()=>{
  let fatal=0,created=0;
  const live=new LiveNotifications({eventTicket:async()=>{throw new TransportError(401);},eventURL:()=>"wss://example.test/events"},()=>{created++;return new Socket();},()=>{},()=>fatal++);
  live.start();await tick();assert.equal(fatal,1);assert.equal(created,0);live.stop();
});
test("a socket that throws while closing still schedules a retry",async()=>{
  const callbacks=[];const socket=new Socket();socket.close=()=>{throw new Error("synthetic close failure");};
  const live=new LiveNotifications({eventTicket:async()=>"ticket",eventURL:()=>"wss://example.test/events"},()=>socket,()=>{},()=>assert.fail("unexpected fatal"),(fn,delay)=>{callbacks.push({fn,delay});return callbacks.length;},()=>{},()=>0.5);
  live.start();await tick();callbacks[0].fn();assert.equal(callbacks[1].delay,1000);live.stop();
});
test("handshake timeout and socket failures retry even if close never emits an event",async()=>{
  for(const failure of ["timeout","error","invalid","send"]){
    const callbacks=[],sockets=[];let hints=0;
    const live=new LiveNotifications({eventTicket:async()=>"ticket",eventURL:()=>"wss://example.test/events"},()=>{
      const socket=new Socket();socket.close=()=>{socket.closed=true;};if(failure==="send")socket.send=()=>{throw new Error("send failed");};sockets.push(socket);return socket;
    },()=>hints++,()=>assert.fail("unexpected fatal"),(fn,delay)=>{callbacks.push({fn,delay});return callbacks.length;},()=>{},()=>0.5);
    live.start();await tick();const first=sockets[0],staleClose=first.onclose;
    if(failure==="timeout")callbacks[0].fn();else if(failure==="error")first.onerror({});else if(failure==="send")first.onopen({});else first.onmessage({data:"invalid"});
    assert.equal(first.closed,true);assert.equal(callbacks[1].delay,1000);callbacks[1].fn();await tick();assert.equal(sockets.length,2);
    staleClose({});first.onmessage({data:'{"type":"changed"}'});assert.equal(hints,0);assert.equal(callbacks.length,3);
    live.stop();
  }
});
test("an idle ready socket is renewed, and old idle timers cannot close a newer socket",async()=>{
  const callbacks=[],sockets=[];let hints=0;
  const live=new LiveNotifications({eventTicket:async()=>"ticket",eventURL:()=>"wss://example.test/events"},()=>{const socket=new Socket();socket.close=()=>{socket.closed=true;};sockets.push(socket);return socket;},()=>hints++,()=>assert.fail("unexpected fatal"),(fn,delay)=>{callbacks.push({fn,delay});return callbacks.length;},()=>{},()=>0.5);
  live.start();await tick();sockets[0].onopen({});sockets[0].onmessage({data:'{"type":"ready"}'});
  assert.equal(callbacks[1].delay,300000);sockets[0].onmessage({data:'{"type":"changed"}'});assert.equal(callbacks[2].delay,300000);
  callbacks[1].fn();assert.equal(sockets[0].closed,false);callbacks[2].fn();assert.equal(sockets[0].closed,true);assert.equal(callbacks[3].delay,1000);
  callbacks[3].fn();await tick();sockets[1].onopen({});sockets[1].onmessage({data:'{"type":"ready"}'});
  callbacks[2].fn();assert.equal(sockets[1].closed,false);assert.equal(hints,3);
  const last=callbacks.at(-1);live.stop();last.fn();await tick();assert.equal(sockets.length,2);
});
