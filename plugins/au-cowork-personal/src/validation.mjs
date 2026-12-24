import {z} from 'zod';

// Keep the draft-07 vocabulary and key order published by both tool catalogues.
export function inputSchema(schema){
 const {$schema,...body}=z.toJSONSchema(schema,{
  target:'draft-7',io:'input',reused:'inline',
  override({jsonSchema:shape,zodSchema}){
   if(shape.oneOf){shape.anyOf=shape.oneOf;delete shape.oneOf;}
   if(shape.format==='uuid')delete shape.pattern;
   // Put array bounds after items and defaults last.
   for(const key of ['minItems','maxItems','maximum','default']){
    if(!Object.hasOwn(shape,key))continue;
    const value=shape[key];
    delete shape[key];
    shape[key]=value;
   }
   if(zodSchema instanceof z.ZodPipe && zodSchema.out instanceof z.ZodString){
    const {type}=shape;
    delete shape.type;
    const {$schema,...output}=inputSchema(zodSchema.out);
    shape.allOf=[{type},output];
   }
  }
 });
 return {...body,$schema};
}

// These limits count UTF-16 units. Message bodies have separate code point limits.
export function bounded(maxLength,emptyMessage){
 return z.string().check(ctx=>{
  const input=ctx.value;
  if(!input.length)ctx.issues.push({code:'too_small',origin:'string',minimum:1,inclusive:true,input,continue:true,message:emptyMessage??'String must contain at least 1 character(s)'});
  if(input.length>maxLength)ctx.issues.push({code:'too_big',origin:'string',maximum:maxLength,inclusive:true,input,continue:true});
 }).meta({minLength:1,maxLength});
}

// A revision can exceed the safe range. A sentence must pass both positivity
// and safe range checks, including the published redundant lower bound.
const whole=z.number().check(ctx=>{
 if(!Number.isInteger(ctx.value))ctx.issues.push({code:'invalid_type',expected:'int',input:ctx.value,continue:true});
});
export const revision=whole.min(1).meta({type:'integer'});
export const sentence=whole.positive().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)
 .meta({type:'integer',exclusiveMinimum:0,minimum:Number.MIN_SAFE_INTEGER,maximum:Number.MAX_SAFE_INTEGER});

// Only typed submissions expose validation details to agents. Never return input.
function describe(issue){
 const {code,input,expected}=issue;
 switch(code){
  case 'invalid_type':{
   if(expected==='int'||(expected==='number'&&typeof input==='number'))return 'Expected integer, received float';
   const received=input===null?'null':Array.isArray(input)?'array':typeof input;
   return input===undefined?'Required':`Expected ${expected}, received ${received}`;
  }
  case 'invalid_format':return 'Invalid';
  case 'invalid_union':return `Invalid discriminator value. Expected '${issue.options.join("' | '")}'`;
  case 'unrecognized_keys':return `Unrecognized key(s) in object: '${issue.keys.join("', '")}'`;
  case 'too_small':case 'too_big':{
   const small=code==='too_small',limit=small?issue.minimum:issue.maximum;
   if(issue.origin==='array')return `Array must contain at most ${limit} element(s)`;
   if(issue.origin==='string')return small?issue.message:`String must contain at most ${limit} character(s)`;
   return `Number must be ${small?'greater':'less'} than ${issue.inclusive?'or equal to ':''}${limit}`;
  }
  default:return issue.message;
 }
}

export function submissionFields(issues){
 const fields=[];
 for(const issue of issues){
  // A string can trigger the array length check as well as the type error.
  const code=({invalid_format:'invalid_string',invalid_union:'invalid_union_discriminator'})[issue.code]??issue.code;
  const path=issue.path.join('.');
  if(code==='too_big'&&fields.at(-1)?.code==='invalid_type'&&fields.at(-1).path===path&&issue.origin!=='number')continue;
  fields.push({path,code,message:describe(issue).slice(0,512)});
  // JSON exponents can overflow. Zod 3 reported the failed bounds too.
  if(issue.expected==='number'&&typeof issue.input==='number'&&Math.abs(issue.input)===Infinity){
   const bound=(code,limit,inclusive=true)=>fields.push({path,code,message:describe({code,minimum:limit,maximum:limit,inclusive})});
   if(path==='reply_to_sentence'){
    if(issue.input<0){bound('too_small',0,false);bound('too_small',Number.MIN_SAFE_INTEGER);}
    else bound('too_big',Number.MAX_SAFE_INTEGER);
   }else if(issue.input<0)bound('too_small',1);
  }
  if(fields.length>=30)break;
 }
 return fields.slice(0,30);
}
