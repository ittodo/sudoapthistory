import test from'node:test';import assert from'node:assert/strict';
import{mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,cpSync,existsSync}from'node:fs';import{join}from'node:path';import{tmpdir}from'node:os';import{createHash}from'node:crypto';
import{GenerationFileSession,compactGenerationScopes,generationScopeProducers,sameCheckpoint}from'./housing-generation-batch.mjs';
import {fileURLToPath} from 'node:url';
import{buildHousingRegions}from'./build-housing-regions.mjs';import*as codec from'../js/generated/housing-columns.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');

test('real dependency graph isolates stages and retains checks across whole-run producer changes',()=>{
 const root=mkdtempSync(join(tmpdir(),'generation-producers-')),site=fileURLToPath(new URL('../',import.meta.url)),cache=join(root,'cache'),output=join(root,'out'),other=join(root,'next');
 try{
  for(const name of ['tools','js'])cpSync(join(site,name),join(root,name),{recursive:true,filter:p=>!p.includes('node_modules')&&!p.includes('native-projection')&&!p.includes('test-')});
  const initial=generationScopeProducers(root),edit=p=>writeFileSync(join(root,p),readFileSync(join(root,p),'utf8')+'\n// changed\n');
  edit('js/market-rental-model.js');assert.deepEqual(generationScopeProducers(root),initial,'statistics code is not a packing dependency');
  edit('tools/build-housing-from-native.mjs');assert.deepEqual(generationScopeProducers(root),initial,'orchestration is not a byte producer');
  edit('js/housing-sale-direct.mjs');assert.deepEqual(generationScopeProducers(root),initial,'supplement lookup is not a detail encoding dependency');
  edit('js/housing-sale-detail.mjs');const sale=generationScopeProducers(root);assert.notEqual(sale.sale,initial.sale,'shared sale encoding remains a producer dependency');for(const k of ['region','rental','contract-archive'])assert.equal(sale[k],initial[k],k);
  edit('tools/build-contract-archive.mjs');const archive=generationScopeProducers(root);
  assert.notEqual(archive['contract-archive'],sale['contract-archive']);for(const k of ['region','sale','rental'])assert.equal(archive[k],sale[k],k);
  edit('tools/housing-native-readers.mjs');const native=generationScopeProducers(root);assert.notEqual(native.region,archive.region);assert.equal(native.sale,archive.sale);assert.equal(native.rental,archive.rental);assert.equal(native['contract-archive'],archive['contract-archive']);
  const path='data/contracts/apartment-rent/11110/archive-details.bin',identity={11110:{complexes:['A'],areas:[[0,'59.1']]}};
  mkdirSync(join(output,path,'..'),{recursive:true});mkdirSync(other);writeFileSync(join(output,path),'same contract bytes');
  const batch={schema:1,seq:0,revision:'unchanged',batches:[]},session=(o,engine)=>new GenerationFileSession({site:root,output:o,cache,batch,engine});
  const first=session(output,'rust-before');first.save('contract-archive/11110',['same-inputs'],identity,{rows:1},[path]);cpSync(first.finish().pending,join(cache,'generation-consumer.json'));
  assert.ok(session(other,'rust-operating-lock-fix').load('contract-archive/11110',['same-inputs'],identity,()=>true,()=>{}));
  const original=readFileSync(join(cache,'generation-consumer.json'));
  edit('js/housing-contract-detail.mjs');assert.equal(session(other,'rust-operating-lock-fix').peek('contract-archive/11110'),null,'actual contract format change rebuilds');
  assert.deepEqual(readFileSync(join(cache,'generation-consumer.json')),original,'reader never re-signs prior receipts');
  const receipt=JSON.parse(original);delete receipt.body.producerContract;receipt.sha256=hash(JSON.stringify(receipt.body));writeFileSync(join(cache,'generation-consumer.json'),JSON.stringify(receipt));
  assert.equal(session(other,'rust-before').metrics.mode,'PRODUCER_BASELINE','old global-only proof is not promoted');
  const before= generationScopeProducers(root);edit('js/generated/housing-columns.mjs');const shared=generationScopeProducers(root);for(const k of Object.keys(before))assert.notEqual(shared[k],before[k],k+' codec dependency');
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('delta retains all changes, excludes anchor, binds checkpoint bytes and rejects broken chains',()=>{
 const root=mkdtempSync(join(tmpdir(),'generation-delta-')),cache=join(root,'cache'),output=join(root,'out'),checkpoint=join(cache,'generation-consumer.json');mkdirSync(cache);mkdirSync(output);
 const rows=Array.from({length:12},(_,i)=>{const seq=i+1,payload=' '+JSON.stringify({schema:1,previousRevision:'r'+i,revision:'r'+seq,complete:true})+' ';return{seq,payload,digest:hash(payload)};});
 const body={schema:1,producerContract:2,status:'CANDIDATE_VERIFIED',checkpoint,output,seq:2,revision:'r2',scopes:{}};
 const save=b=>{const bytes=JSON.stringify({body:b,sha256:hash(JSON.stringify(b))});writeFileSync(checkpoint,bytes);return bytes;};
 const bytes=save(body),delta={schema:2,checkpointSha256:hash(bytes),startSeq:2,startRevision:'r2',anchor:rows[1],seq:12,revision:'r12',batches:rows.slice(2)};
 const session=batch=>new GenerationFileSession({site:root,output,cache,batch,engine:'e'});
 try{
  assert.equal(session(delta).metrics.batchesConsumed,10);assert.equal(session({...delta,seq:2,revision:'r2',batches:[]}).metrics.batchesConsumed,0);
  assert.equal(session({schema:1,seq:12,revision:'r12',batches:rows}).metrics.batchesConsumed,10,'schema1 remains supported');
  for(const mutate of [b=>b.batches.pop(),b=>b.batches.splice(3,1),b=>b.anchor=null,b=>b.anchor.digest='bad',b=>b.anchor.seq=1,b=>b.startSeq=13,b=>b.startRevision='wrong',b=>b.revision='wrong',b=>b.batches[4].digest='bad']){const b=structuredClone(delta);mutate(b);assert.throws(()=>session(b));}
  const incomplete=structuredClone(delta);incomplete.batches[5].payload=JSON.stringify({...JSON.parse(incomplete.batches[5].payload),complete:false});incomplete.batches[5].digest=hash(incomplete.batches[5].payload);assert.equal(session(incomplete).metrics.mode,'INCOMPLETE_BASELINE');
  writeFileSync(checkpoint,bytes+'\n');assert.throws(()=>session(delta),/changed after snapshot/);save(body);
  const mismatch={...body,revision:'wrong'};const mismatchBytes=save(mismatch);assert.throws(()=>session({...delta,checkpointSha256:hash(mismatchBytes)}),/cursor mismatch/);
  writeFileSync(checkpoint,'broken');assert.throws(()=>session(delta));rmSync(checkpoint);assert.throws(()=>session(delta),/checkpoint missing/);assert.equal(session({schema:1,seq:12,revision:'r12',batches:rows}).metrics.mode,'BASELINE');
  const zero={...body,seq:0,revision:'r0'},zeroBytes=save(zero);assert.equal(session({...delta,checkpointSha256:hash(zeroBytes),startSeq:0,startRevision:'r0',anchor:null,batches:rows}).metrics.batchesConsumed,12);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('retained DB chain, current revision, cache corruption and identity movement cannot silently reuse',()=>{
 const root=mkdtempSync(join(tmpdir(),'generation-chain-')),cache=join(root,'cache'),output=join(root,'out'),path='data/daily/regions/11110/quarters/2026-Q4.bin';
 mkdirSync(join(output,path,'..'),{recursive:true});writeFileSync(join(output,path),'verified');
 const batch={schema:1,revision:'a',seq:0,batches:[]},identity={11110:{complexes:['A'],areas:[[0,'59.01']]}};
 const session=(o=output,b=batch)=>new GenerationFileSession({site:root,output:o,cache,batch:b,engine:'e'});
 try{
  const first=session();first.save('q',['key'],identity,{rows:1},[path]);const pending=first.finish();cpSync(pending.pending,join(cache,'generation-consumer.json'));
  const other=join(root,'other');mkdirSync(other);assert.ok(session(other).load('q',['key'],identity,p=>p===path,()=>{}));
  assert.equal(session(other).load('q',['key'],{11110:{complexes:['B'],areas:[[0,'59.01']]}},()=>true,()=>{}),null);
  assert.throws(()=>session(other,{...batch,revision:'unrecorded'}),/revision missing/);
  assert.throws(()=>session(other,{schema:1,revision:'b',seq:2,batches:[]}),/not current/);
  const payload=JSON.stringify({schema:1,previousRevision:'wrong',revision:'b',complete:true});
  assert.throws(()=>session(other,{schema:1,revision:'b',seq:1,batches:[{seq:1,payload,digest:hash(payload)}]}),/gap/);
  const incomplete=JSON.stringify({schema:1,previousRevision:'a',revision:'b',complete:false});
  assert.equal(session(other,{schema:1,revision:'b',seq:1,batches:[{seq:1,payload:incomplete,digest:hash(incomplete)}]}).old,null);
  writeFileSync(join(output,path),'damaged');assert.throws(()=>session(other).load('q',['key'],identity,()=>true,()=>{}),/output changed/);
  const receipt=JSON.parse(readFileSync(join(cache,'generation-consumer.json')));receipt.body.seq++;writeFileSync(join(cache,'generation-consumer.json'),JSON.stringify(receipt));assert.throws(()=>session(other),/checkpoint corrupt/);
 }finally{rmSync(root,{recursive:true,force:true});}
});


test('accepted no-change retains quarter/state proofs; correction, changed opening, append and removal match full output',()=>{
 const base=mkdtempSync(join(tmpdir(),'generation-quarter-')),site=join(base,'site'),cache=join(base,'cache'),code='11110';
 const months=['2026-01','2026-02','2026-04','2026-09'],price=Object.fromEntries(months.map(m=>[m,1])),state=structuredClone(price),sources={},calls=[],openingCalls=[];
 const identity={complexes:['old'],areas:[[0,'59.1']]},regions=new Map([[code,{identity,metadata:{complexes:[{id:'old',r:1}],areas:[]}}]]);
 const emit=(p,v)=>{const b=Buffer.from(JSON.stringify(v));mkdirSync(join(site,p,'..'),{recursive:true});writeFileSync(join(site,p),b);sources[p]=hash(b);};
 const readers={regionFingerprint:()=>JSON.stringify([price,state,Object.keys(readers.daily.manifest.regional.bases[code])]),periodFingerprint:(c,ms)=>JSON.stringify(ms.map(m=>[m,price[m],state[m]])),stateFingerprint:(c,ms)=>JSON.stringify(ms.map(m=>[m,state[m]])),verify:()=>{}};
 const rows=(kind,month,opening=false)=>{const date=Number(month.replace('-','')+'01'),p=100+(opening?state[month]:price[month]);return kind==='daily'?(opening?[[code+':0',date,p,p,p,1]]:[[code+':0',date,p,2,0,null,null,null,null,0,'01'.repeat(10),null]]):[[code+':0','59.1',date,p,2,0,3,0,null,null,null,null,null,101,0,null,null,'02'.repeat(10)]];};
 let n=0;const batch=revision=>{if(revision==='before')return{schema:1,seq:0,revision,batches:[]};const payload=JSON.stringify({schema:1,previousRevision:'before',revision,complete:true});return{schema:1,seq:1,revision,batches:[{seq:1,payload,digest:hash(payload)}]};};
 const build=(revision,accept=false,full=false)=>{const output=join(base,'out'+n++);let input=batch(revision);const checkpoint=join(cache,'generation-consumer.json');
  if(!full&&existsSync(checkpoint)){const bytes=readFileSync(checkpoint),body=JSON.parse(bytes).body;input={...input,schema:2,checkpointSha256:hash(bytes),startSeq:body.seq,startRevision:body.revision,anchor:input.batches.find(b=>b.seq===body.seq)??null,batches:input.batches.filter(b=>b.seq>body.seq)};}
  const session=full?null:new GenerationFileSession({site,output,cache,batch:input,engine:'test-engine'});
  const result=buildHousingRegions(site,output,codec,{readers,cacheDir:full?null:cache,generationSession:session});const consumption=session?.finish();if(accept)cpSync(consumption.pending,join(cache,'generation-consumer.json'));
  return{output,result,consumption};};
 const equal=(a,b)=>{for(const kind of ['daily','rental'])assert.equal(hash(readFileSync(join(a.output,'data/'+kind+'/index.json'))),hash(readFileSync(join(b.output,'data/'+kind+'/index.json'))),kind+' exact manifest bytes');};
 try{
  emit('data/map/index.json',{});emit('data/rental/rates.json',{});emit('data/rental/summary.json',{});
  for(const kind of ['daily','rental']){const manifest={schema:2,sources,regional:{bases:{[code]:Object.fromEntries(months.map(m=>[m,true]))}}};emit('data/'+kind+'/index.json',manifest);readers[kind]={manifest,table:{regions},inputs:{},regionMonth(c,m){calls.push(kind+m);return{rows:rows(kind,m),opening:rows(kind,m,true),updates:[]};}};}
  readers.regionOpening=(kind,c,m)=>{openingCalls.push(kind+m);return rows(kind,m,true);};
  build('before',true);const unchanged=build('before',true);assert.equal(unchanged.result.metrics[0].regionReused,true);
  const accepted=JSON.parse(readFileSync(join(cache,'generation-consumer.json')));assert.ok(accepted.body.scopes['quarter/11110/2026-Q1']);assert.ok(accepted.body.scopes['state-year/11110/2026']);
  calls.length=0;price['2026-09']++;const corrected=build('corrected');assert.equal(calls.length,2);assert.equal(openingCalls.length,0);assert.equal(corrected.result.metrics[0].quartersReused,2);equal(corrected,build('corrected',false,true));
  price['2026-04']++;state['2026-09']++;calls.length=0;openingCalls.length=0;const opening=build('state-corrected');assert.equal(calls.length,4);assert.equal(openingCalls.length,4);equal(opening,build('state-corrected',false,true));
  identity.complexes.push('new');identity.areas.push([1,'80.1234']);const appended=build('appended');equal(appended,build('appended',false,true));
  for(const kind of ['daily','rental'])delete readers[kind].manifest.regional.bases[code]['2026-04'];const removed=build('removed');equal(removed,build('removed',false,true));
  const path='data/daily/regions/11110/quarters/2026-Q1.bin';writeFileSync(join(unchanged.output,path),'damaged');price['2026-09']++;assert.throws(()=>build('damaged'),/cached output changed/);
 }finally{rmSync(base,{recursive:true,force:true});}
});

test('exact excluded-sale integer keys survive pending serialization and cannot alias text or numbers',()=>{
 const root=mkdtempSync(join(tmpdir(),'generation-exact-key-')),cache=join(root,'cache'),output=join(root,'out'),other=join(root,'next');
 const path='data/sale-details/11110/excluded.bin',identity={11110:{complexes:['source'],areas:[[0,'59.01']],source:[['source',false]]}};
 mkdirSync(join(output,path,'..'),{recursive:true});mkdirSync(other);writeFileSync(join(output,path),'exact fact bytes');
 const batch={schema:1,revision:'current',seq:0,batches:[]},session=o=>new GenerationFileSession({site:root,output:o,cache,batch,engine:'current'});
 const key=amount=>['sale','11110',[[0,20261001,amount,1,null,4,'ab'.repeat(10)]]];
 try{
  const first=session(output);first.save('sale/11110',key(600001n),identity,{rows:1},[path]);
  const pending=first.finish(),body=JSON.parse(readFileSync(pending.pending)).body;
  assert.match(body.scopes['sale/11110'].key,/^[a-f0-9]{64}$/);cpSync(pending.pending,join(cache,'generation-consumer.json'));
  const next=session(other),emitted=[];assert.deepEqual(next.load('sale/11110',key(600001n),identity,p=>p===path,(p,b)=>emitted.push(b.toString())),{rows:1});
  assert.deepEqual(emitted,['exact fact bytes']);
  for(const amount of [600001,'600001',['bigint','600001'],600002n])assert.equal(session(other).load('sale/11110',key(amount),identity,p=>p===path,()=>{}),null);
  const large=9007199254740993n;first.save('large',key(large),identity,{rows:1},[path]);assert.doesNotThrow(()=>first.finish());
  assert.throws(()=>first.save('invalid',key(Infinity),identity,{},[path]),/finite/);
 }finally{rmSync(root,{recursive:true,force:true});}
});


test('dictionary deduplicates exact snapshots, keeps append prefixes and preserves legacy receipts',()=>{
 const root=mkdtempSync(join(tmpdir(),'generation-identity-dictionary-')),cache=join(root,'cache'),output=join(root,'out'),nextOutput=join(root,'next'),path='data/daily/regions/11110/quarters/2026-Q4.bin';
 mkdirSync(join(output,path,'..'),{recursive:true});mkdirSync(nextOutput);writeFileSync(join(output,path),'same facts');
 const batch={schema:1,revision:'same',seq:0,batches:[]},identity={11110:{complexes:['A'],areas:[[0,'59.12345']]}};
 const session=o=>new GenerationFileSession({site:root,output:o,cache,batch,engine:'tested'});
 try{
  const first=session(output);first.save('region/11110',['region'],identity,{rows:1},[path]);first.save('quarter/11110/2026-Q4',['quarter'],identity,{rows:1},[path]);
  const pending=first.finish(),receipt=JSON.parse(readFileSync(pending.pending));assert.equal(receipt.body.identityStorage,'dictionary-v1');assert.equal(Object.keys(receipt.body.identities).length,1);assert.equal(pending.identityReferences,2);
  assert.equal(receipt.body.scopes['region/11110'].identity,undefined);cpSync(pending.pending,join(cache,'generation-consumer.json'));
  identity[11110].complexes.push('new');identity[11110].areas.push([1,'80.0001']);
  const next=session(nextOutput);assert.ok(next.load('region/11110',['region'],identity,()=>true,()=>{}));assert.ok(next.scopes['quarter/11110/2026-Q4']);assert.equal(next.scopes['region/11110'].identity,next.scopes['quarter/11110/2026-Q4'].identity);
  assert.equal(next.load('region/11110',['region'],{11110:{complexes:['B'],areas:[[0,'59.12345']]}},()=>true,()=>{}),null);
  // A real legacy body is read as-is, never re-signed or overwritten by the reader.
  const legacy={...receipt.body};delete legacy.identityStorage;delete legacy.identities;legacy.scopes=Object.fromEntries(Object.entries(receipt.body.scopes).map(([name,{identityRef,...value}])=>[name,{...value,identity:receipt.body.identities[identityRef]}]));
  const legacyBytes=JSON.stringify({body:legacy,sha256:hash(JSON.stringify(legacy))});writeFileSync(join(cache,'generation-consumer.json'),legacyBytes);
  assert.ok(session(nextOutput).load('region/11110',['region'],identity,()=>true,()=>{}));assert.equal(readFileSync(join(cache,'generation-consumer.json'),'utf8'),legacyBytes);
  const expanded={...legacy.scopes};expanded.other={...expanded['region/11110'],identity:{11110:{complexes:['A','new'],areas:[[0,'59.12345'],[1,'80.0001']]}}};const compact=compactGenerationScopes(expanded);assert.equal(Object.keys(compact.identities).length,2);assert.equal(compact.scopes.other.identityRef===compact.scopes['region/11110'].identityRef,false);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('dictionary contents, references and unknown storage must fail closed even with a valid outer digest',()=>{
 const root=mkdtempSync(join(tmpdir(),'generation-identity-corrupt-')),cache=join(root,'cache'),output=join(root,'out'),other=join(root,'next'),path='data/sale-details/11110/2026.bin';
 mkdirSync(join(output,path,'..'),{recursive:true});mkdirSync(other);writeFileSync(join(output,path),'exact');
 const batch={schema:1,seq:0,revision:'same',batches:[]},identity={11110:{complexes:['A'],areas:[[0,'59.001']]}};
 try{
  const first=new GenerationFileSession({site:root,output,cache,batch,engine:'e'});first.save('sale/11110',['sale'],identity,{rows:1},[path]);const original=JSON.parse(readFileSync(first.finish().pending)).body,id=Object.keys(original.identities)[0];
  const check=(change,error)=>{const b=structuredClone(original);change(b);writeFileSync(join(cache,'generation-consumer.json'),JSON.stringify({body:b,sha256:hash(JSON.stringify(b))}));assert.throws(()=>new GenerationFileSession({site:root,output:other,cache,batch,engine:'e'}),error);};
  check(b=>b.identities[id][11110].areas[0][1]='59.1',/dictionary digest/);
  check(b=>delete b.identities[id],/reference missing/);
  check(b=>b.scopes['sale/11110'].identityRef=[id],/reference missing/);
  check(b=>b.scopes['sale/11110'].identity=identity,/reference missing/);
  check(b=>b.identityStorage='unknown',/storage format/);
  check(b=>delete b.identityStorage,/storage format/);
  check(b=>b.scopes=[],/checkpoint corrupt/);
  check(b=>b.checkpoint=join(other,'generation-consumer.json'),/checkpoint corrupt/);
  // A checkpoint recorded under a moved root matches only the same path from `_ops` on.
  const current=join(root,'15_26','_ops','regional-transaction-cache','b','packed','generation-consumer.json');
  assert.ok(sameCheckpoint(current,current));
  assert.ok(sameCheckpoint(String.raw`Z:\Old\15_26\_ops\regional-transaction-cache\b\packed\generation-consumer.json`,current));
  assert.ok(!sameCheckpoint(String.raw`Z:\Old\15_26\_ops\regional-transaction-cache\other\packed\generation-consumer.json`,current));
  assert.ok(!sameCheckpoint(String.raw`Z:\Old\15_26\_ops\regional-transaction-cache\b\..\b\packed\generation-consumer.json`,current));
  assert.ok(!sameCheckpoint(String.raw`Z:\Old\15_26\_ops\regional-transaction-cache\b\packed\generation-consumer.json`,join(root,'cache','generation-consumer.json')));
 }finally{rmSync(root,{recursive:true,force:true});}
});


test('regional child index carries only contained current byte receipts with compatible identities',()=>{
 const root=mkdtempSync(join(tmpdir(),'generation-child-index-')),cache=join(root,'cache'),output=join(root,'out'),other=join(root,'next'),path='data/daily/regions/11110/quarters/2026-Q4.bin',otherPath='data/daily/regions/11110/quarters/2025-Q4.bin';
 mkdirSync(join(output,path,'..'),{recursive:true});mkdirSync(other);writeFileSync(join(output,path),'current');writeFileSync(join(output,otherPath),'unrelated');
 const batch={schema:1,seq:0,revision:'same',batches:[]},identity={11110:{complexes:['A'],areas:[[0,'59.001']]}};
 const session=o=>new GenerationFileSession({site:root,output:o,cache,batch,engine:'e'});
 try{
  const first=session(output);
  first.save('year/11110/2026',['year'],identity,{rows:1},[path]);
  first.save('quarter/11110/2026-Q4',['good'],identity,{rows:1},[path]);
  first.save('state-year/11110/2026',['foreign byte'],identity,{rows:1},[otherPath]);
  first.save('quarter/11110/2025-Q4',['foreign year'],identity,{rows:1},[path]);
  first.save('quarter/11140/2026-Q4',['foreign region'],identity,{rows:1},[path]);
  first.save('quarter/11110/2026-Q3',['changed identity'],{11110:{complexes:['B'],areas:[[0,'59.001']]}},{rows:1},[path]);
  cpSync(first.finish().pending,join(cache,'generation-consumer.json'));
  const next=session(other);assert.ok(next.load('year/11110/2026',['year'],identity,()=>true,()=>{}));
  assert.deepEqual(Object.keys(next.scopes).sort(),['quarter/11110/2026-Q4','year/11110/2026']);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('missing prior output directory falls back to baseline while corrupt checkpoints and partial output damage still fail',()=>{
 const root=mkdtempSync(join(tmpdir(),'generation-missing-output-')),cache=join(root,'cache'),output=join(root,'out'),nextOutput=join(root,'next'),checkpoint=join(cache,'generation-consumer.json');
 const path='data/daily/regions/11110/quarters/2026-Q4.bin',identity={11110:{complexes:['A'],areas:[[0,'59.001']]}};
 mkdirSync(join(output,path,'..'),{recursive:true});mkdirSync(nextOutput);writeFileSync(join(output,path),'verified');
 const payload=JSON.stringify({schema:1,previousRevision:'r0',revision:'r1',complete:true}),row={seq:1,payload,digest:hash(payload)};
 const schema1={schema:1,seq:1,revision:'r1',batches:[row]};
 try{
  const first=new GenerationFileSession({site:root,output,cache,batch:schema1,engine:'e'});
  first.save('quarter/11110/2026-Q4',['quarter'],identity,{rows:1},[path]);
  cpSync(first.finish().pending,checkpoint);
  const checkpointBytes=readFileSync(checkpoint),delta={schema:2,checkpointSha256:hash(checkpointBytes),startSeq:1,startRevision:'r1',anchor:row,seq:1,revision:'r1',batches:[]};
  // Partial damage inside an existing output directory must still fail closed.
  rmSync(join(output,path));
  assert.throws(()=>new GenerationFileSession({site:root,output:nextOutput,cache,batch:delta,engine:'e'}).load('quarter/11110/2026-Q4',['quarter'],identity,()=>true,()=>{}),{code:'ENOENT'});
  // Replacing the prior output directory with a regular file must fail closed.
  rmSync(output,{recursive:true,force:true});writeFileSync(output,'not a directory');
  assert.throws(()=>new GenerationFileSession({site:root,output:nextOutput,cache,batch:delta,engine:'e'}),/not a directory/);
  // Removing the entire prior output directory falls back cleanly to baseline for both schema 1 and schema 2 delta.
  rmSync(output,{force:true});
  for(const batch of [schema1,delta]){
   const fallback=new GenerationFileSession({site:root,output:nextOutput,cache,batch,engine:'e'});
   assert.equal(fallback.old,null);
   assert.equal(fallback.metrics.mode,'OUTPUT_MISSING_BASELINE');
   assert.equal(fallback.metrics.batchesConsumed,0);
   assert.equal(fallback.peek('quarter/11110/2026-Q4'),null);
   assert.equal(fallback.load('quarter/11110/2026-Q4',['quarter'],identity,()=>true,()=>{}),null);
   mkdirSync(join(nextOutput,path,'..'),{recursive:true});writeFileSync(join(nextOutput,path),'rebuilt');
   fallback.save('quarter/11110/2026-Q4',['quarter'],identity,{rows:1},[path]);
   const finished=fallback.finish();
   assert.equal(finished.status,'PENDING_OUTER_VALIDATION');
   assert.equal(finished.mode,'OUTPUT_MISSING_BASELINE');
   assert.equal(JSON.parse(readFileSync(finished.pending)).body.output,nextOutput);
  }
  // Corrupt checkpoints must still fail even when the prior output directory is absent.
  const original=JSON.parse(checkpointBytes).body;
  for(const [mutate,error] of [
   [b=>{b.output='';},/checkpoint corrupt/],
   [b=>{delete b.output;},/checkpoint corrupt/],
   [b=>{b.identities[Object.keys(b.identities)[0]][11110].areas[0][1]='59.1';},/dictionary digest/],
  ]){
   const b=structuredClone(original);mutate(b);const bytes=JSON.stringify({body:b,sha256:hash(JSON.stringify(b))});
   writeFileSync(checkpoint,bytes);
   assert.throws(()=>new GenerationFileSession({site:root,output:nextOutput,cache,batch:{...delta,checkpointSha256:hash(bytes)},engine:'e'}),error);
  }
  const badDigest=JSON.parse(checkpointBytes);badDigest.body.seq++;writeFileSync(checkpoint,JSON.stringify(badDigest));
  assert.throws(()=>new GenerationFileSession({site:root,output:nextOutput,cache,batch:schema1,engine:'e'}),/checkpoint corrupt/);
 }finally{rmSync(root,{recursive:true,force:true});}
});
