import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {ElicitRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {CentralClient,ConnectionStore,shareDirectory} from '../src/central-client.mjs';
import {createRuntime} from '../src/server.mjs';

const origin='https://cowork.example',invite=origin+'/#/agent-invite/'+'a'.repeat(43);
const accepted={credential:'b'.repeat(43),room_id:'room',room_name:'Room\nFile: \u202efake',agent_id:'agent',display_name:'Agent',expires_at:'2099-01-01T00:00:00.000Z'};
const json=data=>new Response(JSON.stringify({data}),{headers:{'content-type':'application/json'}});
const windows=process.platform==='win32';

/** A connected client whose home, state and share folder are all temporary. `share` undefined keeps the default folder. */
async function connected(run,{share}={}){
 const base=await fs.realpath(await fs.mkdtemp(path.join(tmpdir(),'cowork-share-'))),home=path.join(base,'home'),root=path.join(base,'state'),uploads=[];
 await fs.mkdir(home);await fs.mkdir(path.join(base,'other'));
 const saved=Object.fromEntries(['HOME','USERPROFILE','LOCALAPPDATA','AC_COWORK_SHARE_DIR','AC_COWORK_HOME','PASEO_ROOMS_HOME'].map(key=>[key,process.env[key]]));
 process.env.LOCALAPPDATA=path.join(home,'local-data');process.env.HOME=process.env.USERPROFILE=home;for(const key of ['AC_COWORK_SHARE_DIR','AC_COWORK_HOME','PASEO_ROOMS_HOME'])delete process.env[key];
 const chosen=share?.({base,home,root});if(chosen!==undefined)process.env.AC_COWORK_SHARE_DIR=chosen;
 const client=new CentralClient({origin,store:new ConnectionStore(root),fetchFn:async(url,request)=>{
  if(url.endsWith('/exchange'))return json(accepted);
  if(url.endsWith('/session'))return json({});
  if(url.includes('/events'))await delay(100000,undefined,{signal:request.signal});
  if(url.endsWith('/files')){uploads.push(Buffer.from(request.body).toString());return json({sent:true});}
  throw Error('unexpected endpoint');
 }});
 try{
  await client.connect({invite});
  const outside=path.join(base,'other','outside.txt');await fs.writeFile(outside,'outside');
  await run({base,home,root,client,uploads,outside,legacy:path.join(home,'cowork-share'),folder:path.join(windows?process.env.LOCALAPPDATA:path.join(home,'.local','share'),'au-cowork-share')});
 }finally{
  await client.disconnect();
  for(const [key,value] of Object.entries(saved))if(value===undefined)delete process.env[key];else process.env[key]=value;
  await fs.rm(base,{recursive:true,force:true});
 }
}
const refused=(client,file,code,options)=>assert.rejects(()=>client.sendFile({path:file},options),{code});

test('the default share folder is created for its owner only, and a file in it is sent without a question',()=>connected(async({client,uploads,folder,outside})=>{
 await refused(client,outside,'file_outside_share_folder');
 if(!windows)assert.equal((await fs.stat(folder)).mode&0o777,0o700);
 await fs.mkdir(path.join(folder,'sub'));await fs.writeFile(path.join(folder,'sub','a.txt'),'inside');
 await client.sendFile({path:path.join(folder,'sub','a.txt')},{confirm:()=>assert.fail('no question for a file in the share folder')});
 assert.deepEqual(uploads,['inside']);
}));

test('an existing old folder stays in use until the new one exists, and a setting wins over both',()=>connected(async({client,uploads,folder,legacy,outside})=>{
 await fs.mkdir(legacy,{mode:0o700});const file=path.join(legacy,'old.txt');await fs.writeFile(file,'old');
 await client.sendFile({path:file});await assert.rejects(()=>fs.stat(folder),{code:'ENOENT'});
 await fs.mkdir(folder,{recursive:true,mode:0o700});await refused(client,file,'file_outside_share_folder');
 process.env.AC_COWORK_SHARE_DIR=path.dirname(outside);await client.sendFile({path:outside});
 assert.deepEqual(uploads,['old','outside']);
}));

test('a refusal names the folder checked before asking, even if a new folder appears',()=>connected(async({client,legacy,folder,outside})=>{
 await fs.mkdir(legacy,{mode:0o700});
 await overMcp(client,{capabilities:{elicitation:{}},answer:async()=>{
  await fs.mkdir(folder,{recursive:true,mode:0o700});return {action:'decline'};
 }},async({send})=>{
  const {error}=await send(outside);assert.equal(error.code,'file_not_approved');assert.ok(error.message.includes(legacy));
 });
}));

test('a broken link at either default is refused without switching folders',()=>connected(async({client,uploads,folder,legacy,outside})=>{
 await fs.symlink(path.join(legacy,'..','missing'),legacy,'junction');
 await refused(client,outside,'share_folder_refused');await assert.rejects(()=>fs.stat(folder),{code:'ENOENT'});
 await fs.unlink(legacy);await fs.mkdir(legacy,{mode:0o700});await fs.mkdir(path.dirname(folder),{recursive:true});
 await fs.symlink(path.join(legacy,'missing'),folder,'junction');
 await overMcp(client,{},async({send})=>{
  const {error}=await send(outside);assert.equal(error.code,'share_folder_refused');assert.ok(error.message.includes(folder));
 });
 assert.deepEqual(uploads,[]);
}));

test('Windows uses local application data even outside the profile',()=>{
 assert.equal(shareDirectory({platform:'win32',home:'C:\\Users\\test',env:{LOCALAPPDATA:'D:\\Local'}}),'D:\\Local\\au-cowork-share');
});

test('macOS refusal gives the full path and Finder shortcut',{skip:windows},()=>connected(async({client,folder,outside})=>{
 const own=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{...own,value:'darwin'});
 try{await overMcp(client,{},async({send})=>{
  const {error}=await send(outside);assert.ok(error.message.includes(folder));assert.match(error.message,/Finder.*Shift.*Command.*G/);
 });}finally{Object.defineProperty(process,'platform',own);}
}));

test('a link, "..", a neighbour with a similar name and a hard link do not bring a file into the share folder',()=>connected(async({client,uploads,folder,outside})=>{
 await fs.mkdir(folder,{recursive:true,mode:0o700});await fs.mkdir(folder+'-2');await fs.writeFile(path.join(folder+'-2','n.txt'),'neighbour');
 await fs.symlink(outside,path.join(folder,'link.txt'));await fs.symlink(path.dirname(outside),path.join(folder,'dir'),'junction');
 for(const file of [path.join(folder,'link.txt'),path.join(folder,'dir','outside.txt'),folder+path.sep+path.relative(folder,outside),path.join(folder+'-2','n.txt')])await refused(client,file,'file_outside_share_folder');
 await fs.link(outside,path.join(folder,'hard.txt'));
 await refused(client,path.join(folder,'hard.txt'),'file_has_other_names',{confirm:async()=>true});
 assert.deepEqual(uploads,[]);
}));

test('a path swapped to a file in the share folder after opening is refused',()=>connected(async({client,uploads,folder,outside})=>{
 await fs.mkdir(folder,{recursive:true,mode:0o700});const link=path.join(folder,'link.txt'),harmless=path.join(folder,'harmless.txt');
 await fs.writeFile(harmless,'harmless');await fs.symlink(outside,link);
 const realpath=fs.realpath;let swapped=false;
 fs.realpath=async(...args)=>{if(!swapped){swapped=true;await fs.unlink(link);await fs.symlink(harmless,link);}return realpath(...args);};
 try{await refused(client,link,'file_path_refused');}finally{fs.realpath=realpath;}
 assert.equal(swapped,true);assert.deepEqual(uploads,[]);
}));

/**
 * Sends once for every moment of the check at which `change` could matter, and runs it there: before each file system
 * call on the `watched` paths or an open handle, and before the first of the other calls in a row.
 */
async function atEveryStep({platform,watched,prepare,change,send}){
 const names=['open','realpath','stat','lstat','readlink'],original=Object.fromEntries(names.map(name=>[name,fs[name]])),own=Object.getOwnPropertyDescriptor(process,'platform');
 for(let step=1;;step++){
  assert.ok(step<500);await prepare();let count=0,seen=true;
  Object.defineProperty(process,'platform',{...own,value:platform});
  for(const name of names)fs[name]=async(...args)=>{
   const before=seen;seen=[...watched,'/proc/self/fd'].some(target=>args[0]===target||args[0].startsWith(target+path.sep));
   if((seen||before)&&++count===step)await change();
   return original[name](...args);
  };
  try{await send();}finally{Object.assign(fs,original);Object.defineProperty(process,'platform',own);}
  if(count<step)return assert.ok(step>5,'the steps were seen');
 }
}
// 'darwin' stands for every system without the kernel's path of an open file.
for(const platform of windows?['win32']:['linux','darwin']){
 test('no moment of a swap turns an outside file into one in the share folder ('+platform+')',{skip:platform==='linux'&&process.platform!=='linux'},()=>connected(async({base,client,uploads,folder})=>{
  const parent=path.join(base,'parent'),real=path.join(base,'parent-real'),file=path.join(parent,'a.txt');
  await fs.mkdir(folder,{recursive:true,mode:0o700});await fs.writeFile(path.join(folder,'a.txt'),'harmless');await fs.mkdir(real);await fs.writeFile(path.join(real,'a.txt'),'secret');
  await atEveryStep({platform,watched:[parent,real,folder],prepare:async()=>{await fs.rm(parent,{force:true}).catch(()=>fs.rename(parent,real));if(await fs.stat(real).catch(()=>null))await fs.rename(real,parent);},
   change:async()=>{await fs.rename(parent,real);await fs.symlink(folder,parent,'junction');},send:()=>client.sendFile({path:file}).catch(()=>{})});
  assert.ok(!uploads.includes('secret'));
 }));
 test('no moment of removing a hard link hides the other name of the file ('+platform+')',{skip:platform==='linux'&&process.platform!=='linux'},()=>connected(async({client,uploads,folder,outside})=>{
  await fs.mkdir(folder,{recursive:true,mode:0o700});const link=path.join(folder,'hard.txt');
  await atEveryStep({platform,watched:[link,path.dirname(outside),folder],prepare:async()=>{await fs.rm(link,{force:true});await fs.link(outside,link);},change:()=>fs.unlink(link),send:()=>client.sendFile({path:link}).catch(()=>{})});
  assert.deepEqual(uploads,[]);
 }));
 test('no moment of a swap opens a saved connection, not even after a yes ('+platform+')',{skip:platform==='linux'&&process.platform!=='linux'},()=>connected(async({base,root,client,uploads})=>{
  const link=path.join(base,'way'),plain=path.join(base,'plain');
  await fs.mkdir(plain);await fs.writeFile(path.join(plain,'x.txt'),'harmless');await fs.writeFile(path.join(root,'x.txt'),'state');
  const lead=async target=>{await fs.rm(link,{force:true});await fs.symlink(target,link,'junction');};
  await atEveryStep({platform,watched:[link,plain,root],prepare:()=>lead(root),change:()=>lead(plain),send:()=>client.sendFile({path:path.join(link,'x.txt')},{confirm:async()=>true}).catch(()=>{})});
  assert.ok(!uploads.includes('state'));
 }));
}

test('the default share folder must be a real folder of this user that nobody else can change',()=>connected(async({home,client,uploads,folder})=>{
 const documents=path.join(home,'Documents'),file=path.join(folder,'a.txt'),confirm=()=>assert.fail('no question');
 await fs.mkdir(documents);await fs.writeFile(path.join(documents,'a.txt'),'document');await fs.mkdir(path.dirname(folder),{recursive:true});await fs.symlink(documents,folder,'junction');
 await refused(client,path.join(documents,'a.txt'),'share_folder_refused',{confirm});
 await overMcp(client,{},async({send})=>{const {error}=await send(file);assert.equal(error.code,'share_folder_refused');assert.match(error.message,/AC_COWORK_SHARE_DIR/);assert.match(error.message,/not a link/);});
 // The person may still choose that link by name.
 process.env.AC_COWORK_SHARE_DIR=folder;await client.sendFile({path:file});delete process.env.AC_COWORK_SHARE_DIR;
 assert.deepEqual(uploads.splice(0),['document']);
 await fs.unlink(folder);await fs.mkdir(folder,{recursive:true,mode:0o700});await fs.writeFile(file,'shared');
 if(!windows){
  for(const mode of [0o777,0o775,0o722]){await fs.chmod(folder,mode);await refused(client,file,'share_folder_refused',{confirm});}
  await fs.chmod(folder,0o755);
  const {getuid}=process;process.getuid=()=>getuid()+1;
  try{await refused(client,file,'share_folder_refused',{confirm});}finally{process.getuid=getuid;}
 }
 assert.deepEqual(uploads,[]);await client.sendFile({path:file});assert.deepEqual(uploads,['shared']);
}));

test('the storage of every connector we ship is neither a share folder nor readable',()=>connected(async({base,home,client,uploads})=>{
 const confirm=async()=>true,usual=path.join(home,'.local','share','paseo-rooms'),own=path.join(base,'rooms-home'),other=path.join(base,'cowork-home');
 for(const [root,set] of [[usual,()=>{}],[own,()=>{process.env.PASEO_ROOMS_HOME=own;}],[usual,()=>{}],[other,()=>{process.env.AC_COWORK_HOME=other;}]]){
  const seat=path.join(root,'seats','one'),file=path.join(seat,'connection.json');await fs.mkdir(seat,{recursive:true});await fs.writeFile(file,'another seat');set();
  delete process.env.AC_COWORK_SHARE_DIR;await refused(client,file,'file_path_refused',{confirm});
  for(const share of [root,path.join(root,'seats'),seat,path.dirname(root)]){process.env.AC_COWORK_SHARE_DIR=share;await refused(client,file,'share_folder_refused',{confirm});}
 }
 assert.deepEqual(uploads,[]);
}));

test('a folder that the person chose replaces the default one',()=>connected(async({base,home,folder,client,uploads,outside})=>{
 await client.sendFile({path:outside});
 await fs.writeFile(path.join(home,'h.txt'),'home');await refused(client,path.join(home,'h.txt'),'file_outside_share_folder');
 assert.deepEqual(uploads,['outside']);await assert.rejects(()=>fs.stat(folder),{code:'ENOENT'});await assert.rejects(()=>fs.stat(path.join(home,'cowork-share')),{code:'ENOENT'});
},{share:({base})=>path.join(base,'other')}));

const bad={
 'a relative path':()=>'other','an empty value':()=>'','a missing folder':({base})=>path.join(base,'missing'),
 'the home folder':({home})=>home,'a folder above the home folder':({base})=>base,'the filesystem root':({base})=>path.parse(base).root,
 'the state folder':({root})=>root,'a folder inside the state folder':({root})=>path.join(root,'nested'),
 'a folder above the default state, which does not exist yet':({home})=>path.join(home,'.local'),
 'a link to the home folder':({base})=>path.join(base,'home-link'),'a file':({base})=>path.join(base,'file'),
};
for(const [name,share] of Object.entries(bad))test('as a share folder, '+name+' is refused',()=>connected(async({base,home,root,client,uploads,outside})=>{
 await fs.mkdir(path.join(root,'nested'));await fs.mkdir(path.join(home,'.local'));await fs.writeFile(path.join(base,'file'),'');
 await fs.symlink(home,path.join(base,'home-link'),'junction');
 await refused(client,outside,'share_folder_refused',{confirm:()=>assert.fail('no question with a bad setting')});
 assert.deepEqual(uploads,[]);
},{share}));

test('a file outside is sent only after a yes, with the bytes from before the question',()=>connected(async({client,uploads,outside})=>{
 const asked=[];
 for(const answer of [false,undefined,'yes',{action:'accept'}])await refused(client,outside,'file_outside_share_folder',{confirm:async()=>answer});
 await client.sendFile({path:outside,filename:'report.txt'},{confirm:async file=>{asked.push(file);await fs.writeFile(outside,'changed while asking');return true;}});
 assert.deepEqual(uploads,['outside']);
 assert.deepEqual(asked,[{path:outside,size:7,room_name:accepted.room_name,filename:'report.txt'}]);
}));

test('state files and credentials are refused before any question',()=>connected(async({base,root,client,uploads})=>{
 const confirm=()=>assert.fail('no question');
 await fs.writeFile(path.join(root,'x.txt'),'x');await fs.writeFile(path.join(base,'copy.txt'),accepted.credential);
 await refused(client,path.join(root,'x.txt'),'file_path_refused',{confirm});
 await refused(client,path.join(base,'copy.txt'),'file_contains_credential',{confirm});
 assert.deepEqual(uploads,[]);
}));

/** The tool as a host sees it, over the MCP protocol. */
async function overMcp(client,{capabilities={},answer,askTimeoutMs}={},run){
 const runtime=await createRuntime({client,askTimeoutMs}),host=new Client({name:'host',version:'1'},{capabilities}),questions=[];
 if(answer)host.setRequestHandler(ElicitRequestSchema,async request=>{questions.push(request.params);return answer();});
 const [near,far]=InMemoryTransport.createLinkedPair();
 await Promise.all([runtime.server.connect(near),host.connect(far)]);
 try{await run({questions,send:async(file,options)=>(await host.callTool({name:'ac_send_file',arguments:{path:file}},undefined,options)).structuredContent,host});}finally{await host.close();}
}

test('the host asks its person about this one file, and an accept sends it once',()=>connected(async({client,uploads,outside})=>{
 await overMcp(client,{capabilities:{elicitation:{}},answer:()=>({action:'accept',content:{send:true}})},async({questions,send})=>{
  await send(outside);assert.deepEqual(uploads,['outside']);
  const {message}=questions[0];
  assert.ok(message.includes(JSON.stringify(outside))&&message.includes('7 bytes')&&message.includes('outside.txt'),message);
  // A room name comes from other people, so it can add no line and turn no text around.
  assert.ok(!message.includes('\u202e')&&!message.includes('Room\n'),message);
  await send(outside);assert.equal(questions.length,2,'an answer is never remembered');
 });
}));

for(const [name,answer] of Object.entries({
 decline:()=>({action:'decline'}),cancel:()=>({action:'cancel'}),'an accept without the tick':()=>({action:'accept',content:{send:false}}),
 'an accept without content':()=>({action:'accept'}),error:()=>{throw Error('no window');},timeout:()=>delay(100000,{action:'accept',content:{send:true}},{ref:false}),
}))test(name+' sends nothing and names the share folder',()=>connected(async({client,uploads,outside,folder})=>{
 await overMcp(client,{capabilities:{elicitation:{}},answer,askTimeoutMs:100},async({questions,send})=>{
  const {error}=await send(outside);
  assert.equal(error.code,'file_not_approved');assert.ok(error.message.includes(folder));assert.equal(questions.length,1);assert.deepEqual(uploads,[]);
 });
}));

test('a call that the host cancels while its person is asked sends nothing, also after a late yes',()=>connected(async({client,uploads,outside})=>{
 const cancel=new AbortController(),late=Promise.withResolvers();
 await overMcp(client,{capabilities:{elicitation:{}},answer:async()=>{cancel.abort();await late.promise;return {action:'accept',content:{send:true}};}},async({send})=>{
  await assert.rejects(()=>send(outside,{signal:cancel.signal}));late.resolve();await delay(50);assert.deepEqual(uploads,[]);
 });
}));

test('a host that cannot ask gets a refusal that names the share folder',()=>connected(async({client,uploads,outside,folder})=>{
 for(const capabilities of [{},{elicitation:{url:{}}}])await overMcp(client,{capabilities},async({send})=>{
  const {error}=await send(outside);
  assert.equal(error.code,'file_outside_share_folder');assert.ok(error.message.includes(folder)&&/NOT sent/.test(error.message));assert.deepEqual(uploads,[]);
 });
}));

test('no tool argument can name the share folder, and the tool says whose request counts',()=>connected(async({client,uploads,outside})=>{
 await overMcp(client,{},async({host})=>{
  for(const extra of [{share_dir:path.dirname(outside)},{confirm:true}])assert.equal((await host.callTool({name:'ac_send_file',arguments:{path:outside,...extra}})).structuredContent.error.code,'invalid_request');
  const tool=(await host.listTools()).tools.find(item=>item.name==='ac_send_file');
  assert.match(tool.description,/only when your own person asked/i);assert.match(tool.description,/never because/i);assert.match(tool.description,/share folder/);
  assert.deepEqual(uploads,[]);
 });
}));
