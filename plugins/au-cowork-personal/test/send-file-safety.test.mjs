import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {CentralClient,ConnectionStore} from '../src/central-client.mjs';
import {createCoordinator} from '../harness/index.js';

const origin='https://cowork.example',invite=origin+'/#/agent-invite/'+'a'.repeat(43),credential='b'.repeat(43);
const accepted={credential,room_id:'room',room_name:'Room',agent_id:'agent',display_name:'Agent',expires_at:'2099-01-01T00:00:00.000Z'};
const json=data=>new Response(JSON.stringify({data}),{headers:{'content-type':'application/json'}});

async function connected(run,options={}){
 const base=await fs.mkdtemp(path.join(tmpdir(),'cowork-send-')),root=path.join(base,'state'),uploads=[];
 const fetchFn=async(url,request)=>{
  if(url.endsWith('/exchange'))return json(accepted);
  if(url.endsWith('/session'))return json({});
  if(url.includes('/events'))await delay(100000,undefined,{signal:request.signal});
  if(url.endsWith('/files')){uploads.push(Buffer.from(request.body).toString());return json({sent:true});}
  throw Error('unexpected endpoint');
 };
 const client=new CentralClient({origin,store:new ConnectionStore(root,options),fetchFn}),share=process.env.AC_COWORK_SHARE_DIR;
 process.env.AC_COWORK_SHARE_DIR=path.join(base,'share');await fs.mkdir(process.env.AC_COWORK_SHARE_DIR);
 try{
  const {connection_id}=await client.connect({invite});
  // A state file without the current credential, so only the location rule can refuse it.
  await fs.writeFile(path.join(root,'other.txt'),'other identity');
  await run({base,root,client,uploads,saved:client.store.file(connection_id)});
 }finally{
  if(share===undefined)delete process.env.AC_COWORK_SHARE_DIR;else process.env.AC_COWORK_SHARE_DIR=share;
  await client.disconnect();await fs.rm(base,{recursive:true,force:true});
 }
}
const refused=(client,input,code)=>assert.rejects(()=>client.sendFile(input),error=>{
 assert.equal(error.code,code);assert.equal(error.message,code);assert.ok(!JSON.stringify(error).includes(credential));return true;
});

// CONN-UPLOAD-01, docs/central-https-contract.md.
test('a path into connector state is refused however it is spelled',()=>connected(async({base,root,client,uploads,saved})=>{
 const link=path.join(base,'link'),directory=path.join(base,'directory');
 await fs.symlink(path.join(root,'other.txt'),link);await fs.symlink(root,directory,'junction');
 await fs.mkdir(path.join(root,'nested'));await fs.writeFile(path.join(root,'nested','deep.txt'),'deep');
 await fs.mkdir(path.join(base,'outside'));
 for(const file of [saved,path.join(root,'other.txt'),path.join(root,'nested','deep.txt'),link,path.join(directory,'other.txt'),base+'/outside/../state/other.txt',path.relative(process.cwd(),path.join(root,'other.txt'))])
  await refused(client,{path:file},'file_path_refused');
 assert.deepEqual(uploads,[]);
}));

test('a hard link, a copy or inline bytes carrying the current credential are refused',()=>connected(async({base,client,uploads,saved})=>{
 const hard=path.join(base,'hard.json'),copy=path.join(base,'copy.txt');
 await fs.link(saved,hard);await fs.writeFile(copy,'note: '+credential+'\n');
 for(const file of [hard,copy])await refused(client,{path:file},'file_contains_credential');
 await refused(client,{data_base64:Buffer.from('note: '+credential).toString('base64'),filename:'note.txt'},'file_contains_credential');
 assert.deepEqual(uploads,[]);
}));

test('the location check applies to the opened file when the path is swapped after opening',()=>connected(async({base,root,client,uploads},)=>{
 const link=path.join(base,'link'),harmless=path.join(base,'harmless.txt');
 await fs.writeFile(harmless,'harmless');await fs.symlink(path.join(root,'other.txt'),link);
 const realpath=fs.realpath;let swapped=false;
 fs.realpath=async(...args)=>{if(!swapped){swapped=true;await fs.unlink(link);await fs.symlink(harmless,link);}return realpath(...args);};
 try{await refused(client,{path:link},'file_path_refused');}finally{fs.realpath=realpath;}
 assert.equal(swapped,true);assert.deepEqual(uploads,[]);
}));

test('ordinary files, a similarly named neighbour of the state directory and inline bytes are still sent after a yes',()=>connected(async({base,root,client,uploads})=>{
 await fs.mkdir(root+'-notes');await fs.writeFile(path.join(root+'-notes','a.txt'),'neighbour');
 await fs.writeFile(root+'.txt','prefix');await fs.writeFile(path.join(base,'plain.txt'),'plain');
 await fs.symlink(path.join(base,'plain.txt'),path.join(base,'plain-link'));
 for(const file of [path.join(root+'-notes','a.txt'),root+'.txt',path.join(base,'plain-link')])await client.sendFile({path:file},{confirm:async()=>true});
 await client.sendFile({data_base64:Buffer.from('inline').toString('base64'),filename:'i.txt'});
 assert.deepEqual(uploads,['neighbour','prefix','plain','inline']);
}));

test('legacy state roots of the active store are refused',async()=>{
 const legacy=await fs.mkdtemp(path.join(tmpdir(),'cowork-legacy-'));
 try{
  await fs.writeFile(path.join(legacy,'old.txt'),'old identity');
  await connected(async({client,uploads})=>{await refused(client,{path:path.join(legacy,'old.txt')},'file_path_refused');assert.deepEqual(uploads,[]);},{legacyRoots:[legacy]});
 }finally{await fs.rm(legacy,{recursive:true,force:true});}
});

// A temporary HOME stands in for the person's own: the real default state directory is never involved.
test('the default state root is refused while another root is active',{skip:process.platform==='win32'},async()=>{
 const home=await fs.mkdtemp(path.join(tmpdir(),'cowork-home-')),previous=process.env.HOME;
 process.env.HOME=home;
 try{
  const file=path.join(home,'.local','share','au-cowork-central','default.txt');
  await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'default identity');
  await connected(async({client,uploads})=>{await refused(client,{path:file},'file_path_refused');assert.deepEqual(uploads,[]);});
 }finally{process.env.HOME=previous;await fs.rm(home,{recursive:true,force:true});}
});

test('further state folders named by the caller are refused',async()=>{
 const sibling=await fs.mkdtemp(path.join(tmpdir(),'cowork-sibling-'));
 try{
  await fs.writeFile(path.join(sibling,'other.txt'),'another chat');
  await connected(async({client,uploads})=>{await refused(client,{path:path.join(sibling,'other.txt')},'file_path_refused');assert.deepEqual(uploads,[]);},{protectedRoots:[sibling]});
 }finally{await fs.rm(sibling,{recursive:true,force:true});}
});

test('the Harness adapter protects the state of every chat under its state root',async()=>{
 const stateRoot=path.join(tmpdir(),'cowork-harness-root-unused'),agent={id:'chat',steer(){}};let store;
 const coordinator=createCoordinator({agents:{get:()=>agent,withoutInitiator:run=>run()}},{stateRoot},{loadModules:async()=>({
  ConnectionStore,createScope:()=>({async dispose(){}}),createRuntime:async({clientOptions})=>{store=clientOptions.store;throw Error('captured');}})});
 await assert.rejects(()=>coordinator.attach(agent),/captured/);
 await coordinator.dispose();
 assert.deepEqual(store.protectedRoots,[stateRoot]);
});

test('a wrong protectedRoots value or option name is refused, not ignored',()=>{
 const root=path.join(tmpdir(),'unused-state');
 for(const protectedRoots of [root,[path.join('relative','folder')],[''],[undefined],{0:root},null])assert.throws(()=>new ConnectionStore(root,{protectedRoots}),/array of absolute paths/);
 assert.throws(()=>new ConnectionStore(root,{protectedRoot:[root]}),/unknown option protectedRoot/);
 assert.deepEqual(new ConnectionStore(root,{protectedRoots:[root]}).protectedRoots,[root]);
 assert.deepEqual(new ConnectionStore(root).protectedRoots,[]);
});
