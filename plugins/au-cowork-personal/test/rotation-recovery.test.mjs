import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {CentralClient,ConnectionStore} from '../src/central-client.mjs';

const origin='https://cowork.example',invite=origin+'/#/agent-invite/'+'a'.repeat(43),old='b'.repeat(43),next='c'.repeat(43);
const accepted={credential:old,room_id:'room',room_name:'Room',agent_id:'agent',display_name:'Agent'};
const json=data=>new Response(JSON.stringify({data}),{headers:{'content-type':'application/json'}});
const rejected=(status,code)=>new Response(JSON.stringify({error:{code}}),{status});
const offline=()=>{throw Error('offline');};
const until=async condition=>{for(let attempt=0;attempt<600&&!await condition();attempt++)await delay(25);assert.ok(await condition(),'condition not reached');};

/** A server with one valid credential; rotation revokes it in the same step that issues the next one. */
async function fixture(run){
 const base=await fs.mkdtemp(path.join(tmpdir(),'cowork-rotation-')),store=new ConnectionStore(path.join(base,'state'));
 const server={valid:old,calls:[],rotate:[],session:[]};
 const fetchFn=async(url,request)=>{
  const route=url.slice((origin+'/api/v1/agent').length).split('?')[0],bearer=request.headers.authorization?.slice(7);
  if(route==='/exchange')return json({...accepted,expires_at:new Date(Date.now()+60000).toISOString()});
  server.calls.push(route);
  const fault=route==='/credentials/rotate'?server.rotate.shift():route==='/session'&&server.calls.includes('/credentials/rotate')?server.session.shift():undefined;
  if(fault)return fault();
  if(bearer!==server.valid)return rejected(401,'unauthenticated');
  if(route==='/session')return json({});
  if(route==='/credentials/rotate'){server.valid=next;return json({credential:next,credential_id:'renewed',expires_at:'2099-01-01T00:00:00.000Z'});}
  await delay(100000,undefined,{signal:request.signal});
 };
 const clients=[],client=()=>{const value=new CentralClient({origin,store,fetchFn});clients.push(value);return value;};
 try{await run({server,store,client});}
 finally{for(const value of clients)await value.disconnect();await fs.rm(base,{recursive:true,force:true});}
}
const rotations=server=>server.calls.filter(route=>route==='/credentials/rotate').length;

test('a rotation that never reached the server is retried and the connection keeps working',()=>fixture(async({server,store,client})=>{
 server.rotate.push(offline);
 const agent=client(),{connection_id}=await agent.connect({invite});
 await until(()=>server.calls.includes('/events'));
 const saved=await store.load(connection_id);
 assert.equal(saved.credential,next);assert.equal(saved.rotation_pending,false);assert.equal(rotations(server),2);
}));

test('an uncertain rotation stays in reconnecting while the probe fails, then recovers',()=>fixture(async({server,store,client})=>{
 server.rotate.push(offline);
 server.session.push(offline,()=>rejected(429,'rate_limited'),()=>rejected(500,'internal_error'),()=>new Response('<html>Bad gateway</html>',{status:502}));
 const agent=client(),{connection_id}=await agent.connect({invite}),seen=new Set();
 await until(async()=>{seen.add(agent.monitorState);if(rotations(server)&&server.session.length){assert.equal(rotations(server),1);assert.equal((await store.load(connection_id)).rotation_pending,true);}return server.calls.includes('/events');});
 assert.deepEqual([...seen].filter(state=>!['running','reconnecting'].includes(state)),[]);
 assert.equal((await store.load(connection_id)).credential,next);assert.equal(rotations(server),2);
}));

test('a committed rotation whose answer was lost still stops as uncertain',()=>fixture(async({server,store,client})=>{
 server.rotate.push(()=>{server.valid=next;throw Error('Response lost');});
 const agent=client(),{connection_id}=await agent.connect({invite});
 await until(()=>agent.monitorState==='credential_rotation_uncertain');
 assert.equal((await store.load(connection_id)).rotation_pending,true);assert.equal(rotations(server),1);
 await agent.disconnect();
 await assert.rejects(()=>client().connect({connection_id}),{code:'credential_rotation_uncertain'});
}));

test('a saved connection stuck as pending recovers after a restart',()=>fixture(async({server,store,client})=>{
 server.rotate.push(offline);server.session.push(offline);
 const first=client(),{connection_id}=await first.connect({invite});
 await until(()=>server.calls.includes('/session')&&server.session.length===0);
 await first.disconnect();
 assert.equal((await store.load(connection_id)).rotation_pending,true);
 server.session.push(offline);
 await assert.rejects(()=>client().connect({connection_id}),{code:'central_unavailable'});
 assert.equal((await store.load(connection_id)).rotation_pending,true);
 const restarted=client();await restarted.connect({connection_id});
 await until(()=>restarted.row.credential===next&&restarted.monitorState==='running');
 assert.equal((await store.load(connection_id)).rotation_pending,false);
}));

test('a delayed rotate that commits after the probe leaves a dead credential, never a second one',()=>fixture(async({server,client})=>{
 // The first request is still in transit when the probe answers; the retry is what finds it committed.
 server.rotate.push(offline,()=>{server.valid=next;return rejected(401,'unauthenticated');});
 const agent=client();await agent.connect({invite});
 await until(()=>agent.monitorState==='credential_rotation_uncertain');
 assert.equal(rotations(server),2);
}));

// Startup restore does not check the session first, so the monitor has to settle the pending mark.
test('a stuck connection recovers through startup restore, also when the service is unreachable at first',()=>fixture(async({server,store,client})=>{
 server.rotate.push(offline);server.session.push(offline);
 const first=client(),{connection_id}=await first.connect({invite});
 await until(()=>server.calls.includes('/session')&&server.session.length===0);
 await first.disconnect({preserveWatch:true});
 assert.equal((await store.load(connection_id)).rotation_pending,true);
 server.session.push(offline);
 const restarted=client();await restarted.restore();
 await until(()=>server.calls.includes('/events')&&restarted.row.credential===next);
 assert.equal((await store.load(connection_id)).rotation_pending,false);
}));
