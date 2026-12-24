import test from 'node:test';
import assert from 'node:assert/strict';
import {schemas,id} from '../src/product/contracts.mjs';
import {inputSchema,submissionFields} from '../src/validation.mjs';

const expected_structure={revision:1e20,digest:'sha256:'+'a'.repeat(64)};
const node={kind:'node',expected_structure,node_type:'a',title:' a ',text:'a'};
const reply={kind:'reply',expected_structure,reply_type:'a',text:'a',reply_to_message_id:'a'};
const fields=value=>submissionFields(schemas.submitConversation.safeParse(value,{reportInput:true}).error.issues);

test('over-limit lists are refused without reading even the first item',()=>{
 for(const [schema,key,size] of [[schemas.submitConversation,'relations',65],[schemas.submitArtifactResult,'artifacts',21],[schemas.postMessage,'refs',101]]){
  const list=new Array(size);
  Object.defineProperty(list,0,{get(){assert.fail('read an over-limit element');}});
  const result=schema.safeParse({...node,[key]:list});
  assert.deepEqual(result.error.issues.filter(i=>i.path[0]===key).map(i=>i.code),['too_big']);
 }
});

test('ids and trimmed titles count UTF-16 units, revisions can exceed the safe range',()=>{
 assert.equal(id.safeParse('😀'.repeat(64)).success,true);
 assert.equal(id.safeParse('😀'.repeat(65)).success,false);
 assert.deepEqual(schemas.submitConversation.parse(node),{...node,title:'a',relations:[]});
 assert.equal(fields({...node,title:'😀'.repeat(65)})[0].code,'too_big');
 assert.equal(fields({...node,title:' '})[0].message,'Give the node a title');
 assert.equal(schemas.submitConversation.safeParse({...reply,reply_to_sentence:1e20}).success,false);
 assert.deepEqual(inputSchema(schemas.submitConversation).anyOf[1].properties.reply_to_sentence,
  {type:'integer',exclusiveMinimum:0,minimum:Number.MIN_SAFE_INTEGER,maximum:Number.MAX_SAFE_INTEGER});
});

test('submission field details keep their published codes and messages',()=>{
 assert.deepEqual(fields({kind:'x'}),[{path:'kind',code:'invalid_union_discriminator',message:"Invalid discriminator value. Expected 'node' | 'reply'"}]);
 assert.deepEqual(fields({...reply,reply_to_message_id:'',reply_to_sentence:-0.5}),[
  {path:'reply_to_message_id',code:'too_small',message:'String must contain at least 1 character(s)'},
  {path:'reply_to_sentence',code:'invalid_type',message:'Expected integer, received float'},
  {path:'reply_to_sentence',code:'too_small',message:'Number must be greater than 0'}
 ]);
});

test('a long string in place of a list has one error and overflowing numbers keep all failed bounds',()=>{
 assert.deepEqual(fields({...node,relations:'a'.repeat(65)}),[{path:'relations',code:'invalid_type',message:'Expected array, received string'}]);
 assert.deepEqual(fields({...reply,reply_to_sentence:-Infinity}).map(field=>field.code),['invalid_type','too_small','too_small']);
});
