import {z} from 'zod';

// Keep the draft-07 vocabulary and key order published by both tool catalogues.
export function inputSchema(schema){
 const {$schema,...body}=z.toJSONSchema(schema,{
  target:'draft-7',io:'input',reused:'inline',
  override({jsonSchema:shape,zodSchema}){
   if(shape.oneOf){shape.anyOf=shape.oneOf;delete shape.oneOf;}
   if(shape.format==='uuid')delete shape.pattern;
   if(shape.type==='array'){
    const {type,items,minItems,maxItems,default:value}=shape;
    for(const key of Object.keys(shape))delete shape[key];
    Object.assign(shape,{type,items},minItems===undefined?{}:{minItems},maxItems===undefined?{}:{maxItems},value===undefined?{}:{default:value});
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
