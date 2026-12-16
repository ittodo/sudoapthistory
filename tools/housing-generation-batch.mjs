// Private candidate consumption, bound to DB batches and current producer manifests.
// No public schema change and no DB writes. Checkpoint is accepted by outer Rust prepare.
import{readFileSync,writeFileSync,mkdirSync,realpathSync,lstatSync}from'./cache-store.mjs';
import{join,resolve,dirname,sep}from'node:path';import{createHash}from'node:crypto';
import{codeDependencyEngine as validationEngine}from'./code-dependencies.mjs';
const hash=x=>createHash('sha256').update(x).digest('hex'),eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
// A checkpoint written before the project moved names the old root. It matches only the same path from `_ops` on.
const opsTail=p=>{const parts=p.split(/[\\/]+/),i=parts.indexOf('_ops'),tail=i<0?[]:parts.slice(i);if(!tail.length||tail.some(x=>x===''||x==='.'||x==='..'))return null;const t=tail.join('/');return process.platform==='win32'?t.toLowerCase():t;};
export const sameCheckpoint=(stored,current)=>resolve(stored)===current||(opsTail(current)!==null&&opsTail(stored)===opsTail(current));
// Dependency keys can contain exact integer mantissas from excluded sale facts.
// Encode every value with its type so bigint, decimal text and numbers cannot collide.
// Only the digest is persisted; transaction bytes and public identities stay unchanged.
function dependencyValue(value){
 const type=typeof value;
 if(value===null)return ['null'];
 if(type==='bigint')return ['bigint',value.toString()];
 if(type==='undefined')return ['undefined'];
 if(type==='string'||type==='boolean')return [type,value];
 if(type==='number'){if(!Number.isFinite(value))throw Error('Generation dependency finite number');return [type,Object.is(value,-0)?'-0':value];}
 if(Array.isArray(value))return ['array',value.map(dependencyValue)];
 if(type==='object'&&(Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null))return ['object',Object.entries(value).map(([key,item])=>[key,dependencyValue(item)])];
 throw Error('Generation dependency key type');
}
const dependencyKey=value=>hash(JSON.stringify(dependencyValue(value)));

// Rust provenance describes the whole run. Reuse is instead bound to the code
// that consumes each scope's current inputs and produces its bytes.
const scopeRoots={region:'housing-region-builder',year:'housing-region-builder',quarter:'housing-region-builder','state-year':'housing-region-builder',sale:'build-housing-sales',rental:'build-housing-details','contract-archive':'build-contract-archive'};
export function generationScopeProducers(site){
 const common=validationEngine(site,{roots:['tools/housing-generation-batch.mjs']}),stages=new Map();
 return Object.fromEntries(Object.entries(scopeRoots).map(([kind,name])=>{
  if(!stages.has(name))stages.set(name,hash(JSON.stringify([2,common,validationEngine(site,{roots:['tools/'+name+'.mjs']})])));
  return [kind,stages.get(name)];
 }));
}

// Identity snapshots are shared privately; source arrays may still append during
// packaging. The on-disk dictionary stores exact values once, never renumbers them.
const identityStorage='dictionary-v1';
function validIdentity(value){
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Generation identity dictionary');
 for(const[code,region]of Object.entries(value)){
  if(!/^\d{5}$/.test(code)||!region||typeof region!=='object'||Array.isArray(region)||Object.keys(region).some(k=>!['complexes','areas','source'].includes(k)))throw Error('Generation identity dictionary');
  if(!Array.isArray(region.complexes)||!Array.isArray(region.areas)||region.source!==undefined&&!Array.isArray(region.source))throw Error('Generation identity dictionary');
 }
 return value;
}
export function compactGenerationScopes(scopes){
 const identities={},compact={},memo=new WeakMap();let inlineBytes=0,storedBytes=0;
 for(const[name,scope]of Object.entries(scopes)){
  validIdentity(scope.identity);
  let entry=memo.get(scope.identity);
  if(!entry){const json=JSON.stringify(scope.identity);entry={id:hash(json),bytes:Buffer.byteLength(json)};memo.set(scope.identity,entry);if(!Object.hasOwn(identities,entry.id)){identities[entry.id]=scope.identity;storedBytes+=entry.bytes;}}
  const {identity,...rest}=scope;compact[name]={...rest,identityRef:entry.id};inlineBytes+=entry.bytes;
 }
 return {identityStorage,identities,scopes:compact,metrics:{identityDefinitions:Object.keys(identities).length,identityReferences:Object.keys(compact).length,identityBytesBefore:inlineBytes,identityBytesStored:storedBytes}};
}
function expandGenerationScopes(body,intern){
 if(body.identityStorage===undefined){
  if(body.identities!==undefined)throw Error('Generation identity storage format');
  return Object.fromEntries(Object.entries(body.scopes).map(([name,scope])=>{
   if(scope.identityRef!==undefined)throw Error('Generation identity reference without dictionary');
   return [name,{...scope,identity:intern(validIdentity(scope.identity))}];
  }));
 }
 if(body.identityStorage!==identityStorage||!body.identities||typeof body.identities!=='object'||Array.isArray(body.identities))throw Error('Generation identity storage format');
 const identities={};
 for(const[id,value]of Object.entries(body.identities)){
  if(!/^[a-f0-9]{64}$/.test(id)||hash(JSON.stringify(validIdentity(value)))!==id)throw Error('Generation identity dictionary digest');
  identities[id]=intern(value);
 }
 return Object.fromEntries(Object.entries(body.scopes).map(([name,scope])=>{
  if(scope.identity!==undefined||typeof scope.identityRef!=='string'||!Object.hasOwn(identities,scope.identityRef))throw Error('Generation identity reference missing');
  const {identityRef,...rest}=scope;return [name,{...rest,identity:identities[identityRef]}];
 }));
}
function identityFits(old,now){return Object.entries(old).every(([code,v])=>now[code]&&['complexes','areas','source'].every(k=>(v[k]||[]).every((x,i)=>eq(x,now[code][k]?.[i]))));}
function safe(root,path){if(!/^data\//.test(path)||path.split('/').some(p=>!p||p==='.'||p==='..')||/[\\:]/.test(path))throw Error('Generation output path');let p=root;for(const part of path.split('/')){p=join(p,part);if(lstatSync(p).isSymbolicLink())throw Error('Generation artifact link');}if(realpathSync(p).toLowerCase()!==p.toLowerCase())throw Error('Generation artifact path');return p;}
export class GenerationFileSession{
 constructor({site,output,cache,batch,engine=null}){
  this.output=resolve(output);this.checkpoint=cache?join(resolve(cache),'generation-consumer.json'):null;this.batch=batch;this.old=null;this.scopes={};this.metrics={mode:'BASELINE',scopesReused:0,scopesBuilt:0,rawInputsSkipped:0,bytesReused:0,batchesConsumed:0};
  this.engine=engine??validationEngine(site,{roots:['tools/build-housing-from-native.mjs']});this.producers=generationScopeProducers(site);this.pending=null;this.identityPool=new Map();this.childrenByRegion=new Map();
  if(batch==null)return;
  if(![1,2].includes(batch.schema)||!Number.isSafeInteger(batch.seq)||batch.seq<0||typeof batch.revision!=='string'||!Array.isArray(batch.batches))throw Error('Invalid generation file snapshot');
  const delta=batch.schema===2;
  let seq=0,revision=null;
  if(delta){
   if(!Number.isSafeInteger(batch.startSeq)||batch.startSeq<0||batch.startSeq>batch.seq||typeof batch.startRevision!=='string'||typeof batch.checkpointSha256!=='string'||!/^[a-f0-9]{64}$/.test(batch.checkpointSha256))throw Error('Invalid generation file delta');
   seq=batch.startSeq;revision=batch.startRevision;
   if(seq===0){if(batch.anchor!==null)throw Error('Generation checkpoint anchor');}
   else{const b=batch.anchor;if(!b||b.seq!==seq||typeof b.payload!=='string'||hash(b.payload)!==b.digest)throw Error('Generation checkpoint anchor digest');const v=JSON.parse(b.payload);if(v.schema!==1||v.revision!==revision)throw Error('Generation checkpoint cursor mismatch');}
  }
  for(const b of batch.batches){if(!Number.isSafeInteger(b.seq)||b.seq!==seq+1||hash(b.payload)!==b.digest)throw Error('Generation file batch chain/digest');const v=JSON.parse(b.payload);if(v.schema!==1||(revision!==null&&v.previousRevision!==revision))throw Error('Generation file batch revision');seq=b.seq;revision=v.revision;}
  if(seq!==batch.seq||((delta||seq>0)&&revision!==batch.revision))throw Error('Generation file batches not current');
  if(!this.checkpoint||process.env.NODO_FULL_VERIFY==='1'){if(delta)throw Error('Generation delta requires checkpoint');return;}
  let checkpointBytes;
  try{checkpointBytes=readFileSync(this.checkpoint);}catch(e){if(e.code!=='ENOENT')throw e;if(delta)throw Error('Generation delta checkpoint missing');return;}
  if(lstatSync(this.checkpoint).isSymbolicLink())throw Error('Generation checkpoint link');
  if(delta&&hash(checkpointBytes)!==batch.checkpointSha256)throw Error('Generation checkpoint changed after snapshot');
  const v=JSON.parse(checkpointBytes),body=v.body;
  if(!body||v.sha256!==hash(JSON.stringify(body))||body.schema!==1||body.status!=='CANDIDATE_VERIFIED'||!Number.isSafeInteger(body.seq)||body.seq<0||typeof body.revision!=='string'||!body.scopes||typeof body.scopes!=='object'||Array.isArray(body.scopes)||typeof body.checkpoint!=='string'||!sameCheckpoint(body.checkpoint,this.checkpoint)||typeof body.output!=='string'||!body.output)throw Error('Generation checkpoint corrupt');
  if(body.producerContract!==2){if(delta)throw Error('Generation delta producer contract');this.metrics.mode='PRODUCER_BASELINE';return;}
  if(delta&&(body.seq!==batch.startSeq||body.revision!==batch.startRevision))throw Error('Generation checkpoint cursor mismatch');
  if(body.seq>batch.seq)throw Error('Generation checkpoint ahead of operating DB');
  const after=batch.batches.filter(b=>b.seq>body.seq);let previous=body.revision,expected=body.seq;
  for(const b of after){const v=JSON.parse(b.payload);if(b.seq!==++expected||v.previousRevision!==previous)throw Error('Generation consumption gap');if(v.complete!==true){this.metrics.mode='INCOMPLETE_BASELINE';return;}previous=v.revision;}
  if(previous!==batch.revision)throw Error('Generation consumption revision missing');
  // The stored cursor itself must remain in the retained DB chain.
  if(body.seq>0&&JSON.parse((delta?batch.anchor:batch.batches.find(b=>b.seq===body.seq))?.payload??'null')?.revision!==body.revision)throw Error('Generation checkpoint cursor mismatch');
  const scopes=expandGenerationScopes(body,v=>this.internIdentity(v));
  // Missing prior packed output (for example after cleanup or a project move) falls back to baseline.
  // Corrupt checkpoints above and partial damage inside an existing output directory still fail closed.
  let priorOutput;
  try{priorOutput=realpathSync(body.output);}catch(e){if(e.code==='ENOENT'){this.identityPool.clear();this.metrics.mode='OUTPUT_MISSING_BASELINE';return;}throw e;}
  if(!lstatSync(priorOutput).isDirectory())throw Error('Generation output not a directory');
  this.old={...body,scopes};
  for(const[name,scope]of Object.entries(this.old.scopes)){const [kind,code]=name.split('/');if(['year','quarter','state-year'].includes(kind)){if(!this.childrenByRegion.has(code))this.childrenByRegion.set(code,[]);this.childrenByRegion.get(code).push([name,scope]);}}
  this.metrics.mode='INCREMENTAL';this.metrics.batchesConsumed=after.length;
 }
 internIdentity(identity){
  const serialized=JSON.stringify(validIdentity(identity)),id=hash(serialized);
  if(!this.identityPool.has(id))this.identityPool.set(id,structuredClone(identity));
  return this.identityPool.get(id);
 }
 producer(scope){return this.producers[scope.split('/')[0]]??this.engine;}
 peek(scope){const prior=this.old?.scopes?.[scope];return prior?.producer===this.producer(scope)?prior:null;}
 load(scope,key,identity,allowed,emit){
  const prior=this.peek(scope);if(!prior||prior.key!==dependencyKey(key)||!identityFits(prior.identity,identity))return null;
  const root=realpathSync(this.old.output);
  if(root===this.output||this.output.startsWith(root+sep)||root.startsWith(this.output+sep))throw Error('Generation output overlap');
  const assets=[];for(const[path,r]of Object.entries(prior.files)){if(!allowed(path))throw Error('Generation scope inventory');const p=safe(root,path);if(lstatSync(p).size>25*1024*1024)throw Error('Generation cached file size');const bytes=readFileSync(p);if(bytes.length!==r.bytes||hash(bytes)!==r.sha256)throw Error('Generation cached output changed');assets.push([path,bytes]);}
  for(const[p,b]of assets){emit(p,b);this.metrics.bytesReused+=b.length;}this.scopes[scope]=prior;
  // A verified containing scope also carries its unchanged finer receipts forward.
  const parts=scope.split('/'),contains=name=>{const n=name.split('/');return parts[0]==='region'&&n[1]===parts[1]&&['year','quarter','state-year'].includes(n[0])||parts[0]==='year'&&n[1]===parts[1]&&(n[0]==='state-year'&&n[2]===parts[2]||n[0]==='quarter'&&n[2].startsWith(parts[2]+'-Q'));};
  const fits=new Map([[prior.identity,true]]),identityCompatible=value=>{if(!fits.has(value))fits.set(value,identityFits(value,identity));return fits.get(value);};
  if(['region','year'].includes(parts[0]))for(const[name,child]of this.childrenByRegion.get(parts[1])||[])if(child.producer===this.producer(name)&&contains(name)&&identityCompatible(child.identity)&&Object.entries(child.files).every(([p,r])=>eq(prior.files[p],r)))this.scopes[name]=child;
  this.metrics.scopesReused++;return prior.result;
 }
 save(scope,key,identity,result,paths){
  const files={};for(const path of paths){const b=readFileSync(safe(this.output,path));files[path]={bytes:b.length,sha256:hash(b)};}
  this.scopes[scope]={producer:this.producer(scope),key:dependencyKey(key),identity:this.internIdentity(identity),result,files};this.metrics.scopesBuilt++;
 }
 finish(){
  if(!this.checkpoint||this.batch==null)return {status:'NOT_RUN',...this.metrics};
  mkdirSync(dirname(this.checkpoint),{recursive:true});
  const compact=compactGenerationScopes(this.scopes);Object.assign(this.metrics,compact.metrics);
  const body={schema:1,producerContract:2,status:'CANDIDATE_VERIFIED',engine:this.engine,checkpoint:this.checkpoint,output:realpathSync(this.output),seq:this.batch.seq,revision:this.batch.revision,identityStorage:compact.identityStorage,identities:compact.identities,scopes:compact.scopes};
  this.pending=join(this.output,'generation-consumption.pending.json');writeFileSync(this.pending,JSON.stringify({body,sha256:hash(JSON.stringify(body))}));
  return {status:'PENDING_OUTER_VALIDATION',pending:this.pending,seq:body.seq,revision:body.revision,engine:this.engine,...this.metrics};
 }
}
