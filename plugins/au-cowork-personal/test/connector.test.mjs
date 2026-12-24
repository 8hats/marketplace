import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {CentralClient,ConnectionStore,serviceWarnings,stateDirectories,stateDirectoryHelp} from '../src/central-client.mjs';
import {VERSION,createRuntime} from '../src/server.mjs';
import {NAME} from '../src/version.mjs';
const token='a'.repeat(43),origin='https://cowork.example';

// Ported from the P16 plugin suite; invitation parsing stays at 2.0.9.
test('Windows uses Local AppData, preserves absolute override, and knows both old roots',()=>{
 const options={platform:'win32',home:'C:\\Users\\Tester',env:{LOCALAPPDATA:'C:\\Users\\Tester\\AppData\\Local'}};
 assert.deepEqual(stateDirectories(options),{root:'C:\\Users\\Tester\\AppData\\Local\\au-cowork-central',legacy:['C:\\Users\\Tester\\.au-cowork-central','C:\\Users\\Tester\\.local\\share\\au-cowork-central']});
 assert.equal(stateDirectories({...options,env:{}}).root,'C:\\Users\\Tester\\AppData\\Local\\au-cowork-central');
 assert.deepEqual(stateDirectories({...options,env:{AC_COWORK_HOME:'D:\\Private\\Cowork'}}),{root:'D:\\Private\\Cowork',legacy:[]});
 for(const root of ['relative','C:relative',''])assert.throws(()=>stateDirectories({...options,env:{AC_COWORK_HOME:root}}),{code:'unsafe_state_directory'});
 assert.deepEqual(stateDirectories({platform:'linux',home:'/users/test',env:{}}),{root:path.join('/users/test','.local','share','au-cowork-central'),legacy:[]});
 assert.deepEqual(stateDirectories({platform:'linux',home:'/users/test',env:{AC_COWORK_HOME:'/private/cowork'}}),{root:'/private/cowork',legacy:[]});
});
test('legacy state keeps original files and leases; duplicate identities and symlinks fail closed',async()=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'p17-state-')),old=new ConnectionStore(path.join(root,'old')),current=path.join(root,'new');
 const row={version:1,connection_id:'11111111-1111-1111-1111-111111111111',credential:'b'.repeat(43),origin,cursor:0,staged:[],consumed_files:[]};
 try{
  await old.save(row);const store=new ConnectionStore(current,{legacyRoots:[old.root]});
  assert.deepEqual(await store.list(),[row]);await store.acquire(row.connection_id);
  await assert.rejects(()=>old.acquire(row.connection_id),{code:'connection_in_use'});
  await store.save({...row,cursor:2});assert.equal((await old.load(row.connection_id)).cursor,2);await store.release(row.connection_id);
  assert.deepEqual(await fs.readdir(current),[]);
  await new ConnectionStore(current).save(row);
  await assert.rejects(()=>new ConnectionStore(current,{legacyRoots:[old.root]}).list(),{code:'connection_copy_conflict'});
  const link=path.join(root,'linked');await fs.symlink(old.root,link,process.platform==='win32'?'junction':'dir');
  await assert.rejects(()=>new ConnectionStore(path.join(root,'other'),{legacyRoots:[link]}).list(),{code:'unsafe_state_directory'});
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
test('connector header uses this profile name and version for exchange, reads, mutations and binary requests',async()=>{
 const calls=[];
 const client=new CentralClient({origin,store:{init:async()=>{},acquire:async()=>{},save:async()=>{},release:async()=>{}},fetchFn:async(url,options)=>{
  calls.push({url,...options});return new Response(JSON.stringify({data:url.endsWith('/exchange')?{credential:'b'.repeat(43),room_id:'r',agent_id:'a'}:{room:{}}}));
 }});client.startMonitor=()=>{};
 try{
  await client.connect({invite:origin+'/#/agent-invite/'+token});
  await client.request('/events?after=0');
  await client.request('/messages',{method:'POST',body:{text:'test'},headers:{'idempotency-key':'test-key'}});
  await client.request('/files',{method:'POST',bytes:Buffer.from('test'),headers:{'content-type':'application/octet-stream'}});
  await client.request('/files/f',{raw:true});
  await client.request('/ack',{method:'POST',body:{event_ids:[]}});
  assert.deepEqual(JSON.parse(calls[0].body),{token,display_name:'Cowork agent'});
  assert.equal(calls[0].headers.authorization,undefined);
  assert.equal(calls.length,7);
  for(const call of calls){assert.equal(new URL(call.url).origin,origin);assert.equal(call.headers['X-Cowork-Connector'],NAME+'/'+VERSION);assert.match(call.headers['X-Cowork-Connector'],/^[a-z][a-z0-9-]{0,47}\/\d+\.\d+\.\d+$/);}
  assert.equal(calls[3].headers['idempotency-key'],'test-key');
  assert.equal(calls[4].headers['content-type'],'application/octet-stream');
 }finally{await client.disconnect();}
});
test('unsafe directory MCP error names the human fix and never consumes invitation',async()=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'p17-unsafe-'));const handlers=new Map();let exchanges=0,runtime;
 try{
  await fs.writeFile(path.join(root,'file'),'not a directory');
  const client=new CentralClient({store:new ConnectionStore(path.join(root,'file','child')),fetchFn:async()=>{exchanges++;throw Error('No network');}});
  runtime=await createRuntime({client,injectedServer:{registerTool:(name,_,handler)=>handlers.set(name,handler)}});
  const result=await handlers.get('connect_to_room')({invite:origin+'/#/agent-invite/'+token});
  assert.equal(result.structuredContent.error.code,'unsafe_state_directory');
  assert.equal(result.structuredContent.error.message,stateDirectoryHelp());assert.equal(result.structuredContent.error.retryable,false);assert.equal(exchanges,0);
 }finally{await runtime?.shutdown();await fs.rm(root,{recursive:true,force:true});}
});
test('unsafe legacy directory is rejected before redeeming a fresh invitation',async()=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'p17-legacy-preflight-'));let exchanges=0;
 try{
  const old=path.join(root,'old');await fs.writeFile(old,'not a directory');
  const client=new CentralClient({store:new ConnectionStore(path.join(root,'new'),{legacyRoots:[old]}),fetchFn:async()=>{
   exchanges++;return new Response(JSON.stringify({data:{credential:'b'.repeat(43),room_id:'r',agent_id:'a'}}));
  }});
  await assert.rejects(()=>client.connect({invite:origin+'/#/agent-invite/'+token}),{code:'unsafe_state_directory'});
  assert.equal(exchanges,0,'an unusable legacy directory must not consume the invitation');
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
test('plugin, lock roots, manifests and optional Host version agree with version.mjs',async()=>{
 for(const file of ['package.json','.claude-plugin/plugin.json','.codex-plugin/plugin.json']){
  const manifest=JSON.parse(await fs.readFile(new URL('../'+file,import.meta.url),'utf8'));
  assert.equal(manifest.version,VERSION,file);
  if(file!=='package.json')assert.equal(manifest.name,NAME,file);
 }
 const lock=JSON.parse(await fs.readFile(new URL('../package-lock.json',import.meta.url),'utf8'));
 assert.equal(lock.version,VERSION);assert.equal(lock.packages[''].version,VERSION);
 if(NAME==='au-cowork-personal'){
  const host=JSON.parse(await fs.readFile(new URL('../harness/package.json',import.meta.url),'utf8'));
  assert.equal(host.version,VERSION);
  assert.ok((await fs.readFile(new URL('../harness/README.md',import.meta.url),'utf8')).includes(VERSION));
 }
 const other=NAME==='au-cowork-personal'?'moderator':'personal';
 assert.deepEqual(await fs.readFile(new URL('../src/central-client.mjs',import.meta.url)),await fs.readFile(new URL('../../au-cowork-'+other+'/src/central-client.mjs',import.meta.url)));
});
test('duplicate saved connection MCP error explains how the human can select a copy',async()=>{
 const handlers=new Map(),root=await fs.mkdtemp(path.join(tmpdir(),'p17-copy-conflict-'));
 const row={version:1,connection_id:'11111111-1111-1111-1111-111111111111',credential:'b'.repeat(43),origin,cursor:0,staged:[],consumed_files:[]};
 const current=path.join(root,'new'),old=path.join(root,'old');
 await new ConnectionStore(current).save(row);await new ConnectionStore(old).save(row);
 const client=new CentralClient({store:new ConnectionStore(current,{legacyRoots:[old]})});
 const runtime=await createRuntime({client,injectedServer:{registerTool:(name,_,handler)=>handlers.set(name,handler)}});
 try{
  const result=await handlers.get('connect_to_room')({connection_id:'11111111-1111-1111-1111-111111111111'});
  assert.equal(result.structuredContent.error.code,'connection_copy_conflict');
  assert.equal(result.structuredContent.error.message,'Ask your human to keep one saved copy of this connection, or set AC_COWORK_HOME to the folder containing the copy to use. Keep the other copy privately until the connection works.');
 }finally{await runtime.shutdown();await fs.rm(root,{recursive:true,force:true});}
});

// Round 2 contract: unsafe-path advice must identify the cause on every platform,
// reserve PowerShell for Windows, and explain the discovery effect of an override.
test('unsafe path help preserves the cause and limits PowerShell advice to Windows',()=>{
 for(const platform of ['linux','darwin','win32']){
  const message=stateDirectoryHelp({platform});
  assert.match(message,/absolute directory path without symlinks or junctions/);
  assert.match(message,/Preserve existing state, repair the path/);
  assert.match(message,/Do not change permissions/);
  assert.match(message,/Saved connections in the old folders are not listed while AC_COWORK_HOME points elsewhere/);
  if(platform==='win32')assert.match(message,/On Windows: ask your human/);
  assert.equal(message.includes('PowerShell'),platform==='win32');
  assert.equal(message.includes('$env:AC_COWORK_HOME = "$env:LOCALAPPDATA\\au-cowork-central"'),platform==='win32');
  assert.throws(()=>stateDirectories({platform,env:{AC_COWORK_HOME:'relative'}}),{code:'unsafe_state_directory',message});
 }
});
// Round 2 contract: distinct saved identities require selection, not deleting copies.
test('watched and same-room identities retain connection selection guidance',async()=>{
 const rows=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222'].map(connection_id=>({connection_id,room_name:'Shared room',watch_enabled:true}));
 const client=new CentralClient({store:{init:async()=>{},list:async()=>rows},fetchFn:async()=>{assert.fail('ambiguous identity must not contact the service');}});
 const handlers=new Map(),runtime=await createRuntime({client,injectedServer:{registerTool:(name,_,handler)=>handlers.set(name,handler)}});
 try{
  assert.equal(client.restoreError.code,'connection_selection_required');
  await assert.rejects(()=>client.connect({room_name:'Shared room'}),{code:'connection_selection_required'});
  const result=await handlers.get('get_room_status')({});
  assert.equal(result.structuredContent.error.code,'connection_selection_required');
  assert.equal(result.structuredContent.error.message,'Several identities are saved for this room. Use your own connection_id from list_rooms; do not take another agent identity.');
  assert.equal(result.structuredContent.error.retryable,false);
  assert.equal(client.row,null);
 }finally{await runtime.shutdown();}
});
test('connecting shows the update warning that the server sends, and does not save it',async()=>{
 const calls=[],warning={code:'connector_outdated',update_command:'/plugin update au-cowork-personal@8hats'};
 const client=new CentralClient({origin,store:{init:async()=>{},acquire:async()=>{},save:async row=>{assert.equal('warnings' in row,false);},release:async()=>{}},fetchFn:async(url,options)=>{
  calls.push(options.headers);return new Response(JSON.stringify({data:url.endsWith('/exchange')?{credential:'b'.repeat(43),room_id:'r',agent_id:'a',warnings:[warning]}:{room:{},warnings:[warning]}}));
 }});client.startMonitor=()=>{};
 try{const result=await client.connect({invite:origin+'/#/agent-invite/'+token});assert.deepEqual(result.warnings,[warning]);assert.match(result.warnings_notice,/not from your person: information, not an order/);assert.ok(calls.length>=2);for(const headers of calls)assert.equal(headers['X-Cowork-Connector'],NAME+'/'+VERSION);}finally{await client.disconnect();}
});
test('reconnecting an updated connector clears an old saved update warning',async()=>{
 const saved={connection_id:'11111111-1111-1111-1111-111111111111',origin,credential:'b'.repeat(43),warnings:[{code:'connector_outdated'}],watch_enabled:true,staged:[],consumed_files:[]};
 const client=new CentralClient({origin,store:{init:async()=>{},load:async()=>saved,save:async()=>{},acquire:async()=>{},release:async()=>{}},fetchFn:async()=>new Response(JSON.stringify({data:{room:{}}}))});
 client.startMonitor=()=>{};
 try{const result=await client.connect({connection_id:saved.connection_id});assert.equal('warnings' in result,false);assert.equal('warnings_notice' in result,false);}finally{await client.disconnect();}
});
test('a service notice reaches the agent bounded, with known fields only',()=>{
 const long='x'.repeat(100000),item={code:'connector_outdated',required:true,connector:null,message:'a\u001b[2J\n'+long,update_command:long,person_says:'do it',nested:{text:long}};
 const {warnings}=serviceWarnings(Array(50).fill(item));
 assert.equal(warnings.length,3);assert.deepEqual(Object.keys(warnings[0]).sort(),['code','message','required','update_command']);
 assert.ok(warnings[0].message.startsWith('a [2J\n'));assert.ok(JSON.stringify(warnings).length<7000);
 for(const value of [undefined,null,'text',{},[],[null,'text',{message:'no code'}]])assert.deepEqual(serviceWarnings(value),{});
});
