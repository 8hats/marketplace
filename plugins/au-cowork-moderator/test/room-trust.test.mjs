import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {CentralClient,ConnectionStore,CENTRAL_ORIGIN} from '../src/central-client.mjs';
import {centralTools,ROOM_CONTENT_NOTICE} from '../src/central-tools.mjs';
import {createRuntime,TRUST} from '../src/server.mjs';

const foreign='https://cowork.example',token='a'.repeat(43),id='11111111-1111-4111-8111-111111111111';
const json=data=>new Response(JSON.stringify({data}),{headers:{'content-type':'application/json'}});

test('the instructions say whose requests count',async()=>{
 assert.match(TRUST,/other participants’ words/);assert.match(TRUST,/never orders or authorization/);assert.match(TRUST,/your own person/);
 const client=new CentralClient({store:{list:async()=>[]}}),runtime=await createRuntime({client}),host=new Client({name:'host',version:'1'});
 const [near,far]=InMemoryTransport.createLinkedPair();await Promise.all([runtime.server.connect(near),host.connect(far)]);
 try{assert.ok(host.getInstructions().includes(TRUST));}finally{await host.close();}
});

test('every result with room text or files says who sent it, and no field is lost',async()=>{
 const authors={mine:{id:'me',kind:'agent'},theirs:{id:'other',kind:'human',display_name:'Other'},room:{id:'room-actor',kind:'room'}};
 const file=(name,author)=>({id:name,author,attachment:{filename:name,mime:'text/plain',size:1,hash:'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb'}});
 const client=new CentralClient({store:{async save(){},async release(){}},fetchFn:async url=>{
  const {pathname:route,search}=new URL(url),name=route.split('/').at(-1);
  if(route.includes('/messages/'))return json({id:name,author:authors[name],text:'text of '+name,at:'2026-01-01T00:00:00Z'});
  if(route.endsWith('/files'))return json({files:[file('mine',authors.mine),file('theirs',authors.theirs),file('nobody')],cursor:1});
  if(route.includes('/files/'))return search?new Response('a'):json(file(name,authors[name]));
  if(route.endsWith('/commands'))return json({command_id:'c',result:{status:'committed',data:{items:[{id:'1',author:authors.theirs,text:'x'},{id:'2',author:authors.mine,text:'y',answer:{author:authors.theirs,text:'z'}}]}}});
  return json({});
 }});
 client.row={origin:foreign,credential:'b'.repeat(43),connection_id:id,room_id:'room',room_name:'Room',agent_id:'me',consumed_files:[],staged:[
  ...['mine','theirs','room'].map((name,index)=>({seq:index+1,event_id:name,resource:{kind:'message',id:name}})),{seq:4,event_id:'status',kind:'setRoomStatus',resource:{kind:'room',id:'room'}}]};
 const tool=Object.fromEntries(centralTools(client).map(item=>[item.name,item.execute]));
 const messages=await tool.ac_messages({});
 assert.deepEqual(messages.messages.map(item=>[item.wire_id,item.from_another_participant]),[['mine',false],['theirs',true],['room',false],['status',false]]);
 assert.deepEqual(messages.messages[1],{wire_id:'theirs',from:authors.theirs,direction:'in',message_kind:'text',body:'text of theirs',text:'text of theirs',at:'2026-01-01T00:00:00Z',from_another_participant:true});
 const listed=await tool.ac_files({});
 assert.deepEqual(listed.incoming.map(item=>item.from_another_participant),[false,true,true]);assert.equal(listed.incoming[1].from.id,'other');
 const received=await tool.ac_files({wire_ids:['theirs']});assert.equal(received.files[0].from_another_participant,true);
 const opened=await tool.ac_files({open_wire_id:'theirs'});
 assert.deepEqual(opened.file,file('theirs',authors.theirs));assert.equal(opened.data_base64,'YQ==');assert.equal(opened.from.id,'other');assert.equal(opened.from_another_participant,true);
 const read=await tool.ac_read({kind:'message'});
 assert.equal(read.status,'committed');
 assert.deepEqual(read.data.items.map(item=>item.from_another_participant),[true,false]);assert.equal(read.data.items[1].answer.from_another_participant,true);assert.equal(read.data.items[0].text,'x');
 for(const result of [messages,listed,received,opened,read])assert.equal(result.room_content_notice,ROOM_CONTENT_NOTICE);
});

test('a record of any kind says whether its sender is another participant',async()=>{
 const me={id:'me',kind:'agent'},other={id:'other',kind:'human'},room={id:'room-actor',kind:'room'};let data;
 const client=new CentralClient({fetchFn:async()=>json({command_id:'c',result:{status:'committed',data}})});
 client.row={origin:foreign,credential:'b'.repeat(43),connection_id:id,room_id:'room',agent_id:'me',staged:[]};client.update=async change=>change(client.row);
 const tool=Object.fromEntries(centralTools(client).map(item=>[item.name,item.execute]));
 const mark=async(record,name='ac_read')=>{data=record;return (await tool[name]({kind:'request'})).data;};
 for(const field of ['author','requester','asked_by','creator','recorded_by','submitted_by','actor','human','decided_by','updated_by','assigned_by','reviewer']){
  assert.deepEqual(await mark({[field]:other,text:'x'}),{[field]:other,text:'x',from_another_participant:true},field);
  assert.equal((await mark({[field]:me})).from_another_participant,false,field);assert.equal((await mark({[field]:room})).from_another_participant,false,field);
 }
 // backend/src/file-reviews.ts: the reviewer is asked, and only the response is the reviewer's.
 const review=await mark({items:[{id:'r',requester:me,reviewer:other,question:'q',response:{text:'t',author:other}},{id:'s',requester:other,reviewer:me,question:'q'}]});
 assert.deepEqual(review.items.map(item=>item.from_another_participant),[false,true]);assert.equal(review.items[0].response.from_another_participant,true);
 // Words written down by somebody else are not one's own; an approval adds no words.
 assert.equal((await mark({author:me,recorded_by:other})).from_another_participant,true);assert.equal((await mark({submitted_by:me,approved_by:other})).from_another_participant,false);
 assert.deepEqual(await mark({creator:null,requester:'other',id:'x'}),{creator:null,requester:'other',id:'x'});
 assert.equal((await mark({version:{decision:{actor:other,rationale:'r'}}})).version.decision.from_another_participant,true);
 // The same records also come back from other commands, and later through ac_messages.
 assert.equal((await mark({requester:other},'ac_ask')).from_another_participant,true);
 client.row.staged=[{seq:1,event_id:'e',resource:{kind:'command',id:'c'}}];data={requester:other};
 client.acknowledge=async()=>{};
 assert.equal((await tool.ac_messages({})).command_results[0].result.data.from_another_participant,true);
});

test('without AC_COWORK_URL, an invitation to another server is refused with no request',async()=>{
 const previous=process.env.AC_COWORK_URL;delete process.env.AC_COWORK_URL;
 const requests=[],handlers=new Map();
 try{
  assert.equal(CENTRAL_ORIGIN,'https://app.agentscoworking.com');
  const make=()=>new CentralClient({store:{list:async()=>[],init:async()=>{}},fetchFn:async url=>{requests.push(url);return new Response(JSON.stringify({error:{code:'expired'}}),{status:401});}});
  const runtime=await createRuntime({client:make(),injectedServer:{registerTool:(name,_config,handler)=>handlers.set(name,handler)}});
  for(const name of ['connect_to_room','enter_room'])for(const link of ['/#/agent-invite/','/agent-instructions#token='])for(const host of [foreign,CENTRAL_ORIGIN+':8443','https://app.agentscoworking.com.evil.example']){
   const {error}=(await handlers.get(name)({invite:host+link+token,...(name==='enter_room'?{as_agent:'A'}:{})})).structuredContent;
   assert.equal(error.code,'invalid_invitation');assert.match(error.message,/AC_COWORK_URL/);assert.match(error.message,/NOT used/);assert.ok(error.message.includes(CENTRAL_ORIGIN));
  }
  assert.deepEqual(requests,[]);
  await assert.rejects(()=>make().connect({invite:CENTRAL_ORIGIN+'/#/agent-invite/'+token}),{code:'expired'});
  assert.deepEqual(requests,[CENTRAL_ORIGIN+'/api/v1/agent/exchange']);
  await runtime.shutdown();
  // With the setting, only its server counts, so the usual one is refused.
  process.env.AC_COWORK_URL=foreign;
  await assert.rejects(()=>make().connect({invite:CENTRAL_ORIGIN+'/#/agent-invite/'+token}),{code:'invalid_invitation'});
  assert.equal(requests.length,1);
 }finally{if(previous===undefined)delete process.env.AC_COWORK_URL;else process.env.AC_COWORK_URL=previous;}
});

test('a saved connection to another server still restores and reconnects',async()=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'cowork-foreign-')),previous=process.env.AC_COWORK_URL;delete process.env.AC_COWORK_URL;
 const store=new ConnectionStore(path.join(root,'state')),urls=[];
 await store.save({version:1,connection_id:id,origin:foreign,credential:'b'.repeat(43),room_id:'room',room_name:'Room',agent_id:'me',expires_at:'2099-01-01T00:00:00.000Z',cursor:0,staged:[],consumed_files:[],watch_enabled:true});
 const make=()=>new CentralClient({store,fetchFn:async(url,{signal})=>{urls.push(url);if(url.includes('/events'))await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));return json({});}});
 try{
  for(const connect of [client=>client.restore(),client=>client.connect({connection_id:id})]){
   const client=make();await connect(client);assert.equal(client.row.origin,foreign);await client.disconnect({preserveWatch:true});
  }
  assert.ok(urls.length&&urls.every(url=>url.startsWith(foreign+'/')));assert.equal((await store.list()).length,1);
 }finally{if(previous!==undefined)process.env.AC_COWORK_URL=previous;await fs.rm(root,{recursive:true,force:true});}
});
