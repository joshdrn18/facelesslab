import test from 'node:test';
import assert from 'node:assert/strict';
import { visualBrief,imageMime,imageFingerprint,lockCharacterDNA,characterContinuitySnapshot,validCharacterReferenceKey,readCharacterReference,exactGroupReference,balancedCastPrompt,normalizeEquipmentState,planEquipmentContinuity,normalizeLocationDNA,planWorldContinuity,locationPrompt,portraitInput,imageDimensions,validatePortraitImage } from '../src/index.js';
test('critical composition rules and actual action survive long character bible',()=>{
 const b=visualBrief({project:{style:'anime'},script:{character_bible:'lore '.repeat(2000),characters:[{name:'Kenji',id:'kenji',visual_identity:'black hair',signature_outfit:'blue jacket'}]},scene:{visual_prompt:'Wide shot of Kenji crossing the station. '+'detail '.repeat(1000),voiceover:'Kenji crosses the station.'},sceneIndex:0,continuation:{ending_state:'The station is dark.'}});
 assert.ok(b.prompt.length<=1700);
 assert.ok(b.continuityPrompt.length<=2048);
 assert.match(b.prompt,/No extra characters, repeated composition, collage/);
 assert.match(b.prompt,/Kenji crosses the station/);
 assert.match(b.prompt,/Cast lock: Kenji/);
 assert.equal(b.shotHint,'Wide establishing shot');
});
test('character name matching does not match substrings',()=>{
 const b=visualBrief({project:{},script:{characters:[{name:'Ann',id:'ann'},{name:'Anna',id:'anna'}]},scene:{voiceover:'Anna runs.',visual_prompt:'Close-up of Anna.'},sceneIndex:1});
 assert.deepEqual(b.sceneCharacters.map(c=>c.id),['anna']);
 assert.equal(b.shotHint,'Intimate close-up');
});
test('image signatures and content hashes distinguish different bytes',async()=>{
 const png=new Uint8Array(40);
 png.set([137,80,78,71,13,10,26,10]);png.set([73,72,68,82],12);
 const view=new DataView(png.buffer);view.setUint32(16,720);view.setUint32(20,1280);
 assert.equal(imageMime(png),'image/png');
 const jpeg=new Uint8Array(40);jpeg.set([255,216,255]);jpeg.set([255,217],38);
 assert.equal(imageMime(jpeg),'image/jpeg');
 assert.equal(imageMime(new Uint8Array(40)),null);
 assert.equal(await imageFingerprint(png),await imageFingerprint(png.slice()));
 assert.notEqual(await imageFingerprint(png),await imageFingerprint(jpeg));
 view.setUint32(16,0);assert.equal(imageMime(png),null);
});

test('DNA lock restores established appearance and reference, remaps aliases and retains absent cast',()=>{
 const old={id:'kenji',name:'Kenji',role:'hero',visual_identity:'black hair, amber eyes',signature_outfit:'blue jacket',distinctive_features:'silver pendant',character_reference_object_key:'users/owner/projects/parent/reference.png'};
 const old2={id:'aya',name:'Aya',visual_identity:'white hair',signature_outfit:'red coat'};
 const result=lockCharacterDNA({characters:[{id:'kenji-new',name:'Kenji',visual_identity:'blond hair',signature_outfit:'green jacket',character_reference_object_key:'untrusted'},{id:'new',name:'New',visual_identity:'brown hair',character_reference_object_key:'untrusted'}],scenes:[{scene:1,character_ids:['kenji-new','new']},{scene:2,character_ids:[]},{scene:3,character_ids:['unknown'],visual_prompt:'Kenji looks up'}]}, {previous_characters:[old,old2]});
 assert.equal(result.characters.length,3);
 assert.deepEqual(result.characters[0],characterContinuitySnapshot(old));
 assert.equal(result.characters[1].id,'aya');
 assert.equal(result.characters[2].character_reference_object_key,undefined);
 assert.deepEqual(result.scenes[0].character_ids,['kenji','new']);
 assert.deepEqual(result.scenes[1].character_ids,[]);
 assert.equal(result.scenes[2].character_ids,undefined);
 assert.ok(result.report.warnings.some(w=>w.code==='ESTABLISHED_DNA_RESTORED'));
});
test('explicit visible cast overrides narrative names including empty scenery shots',()=>{
 const script={characters:[{id:'kenji',name:'Kenji',visual_identity:'black hair'},{id:'aya',name:'Aya',visual_identity:'white hair'}]};
 const make=character_ids=>visualBrief({project:{style:'anime'},script,scene:{character_ids,voiceover:'Kenji remembers Aya',visual_prompt:'Empty hallway'},sceneIndex:0});
 assert.deepEqual(make(['aya']).sceneCharacters.map(c=>c.id),['aya']);
 assert.deepEqual(make([]).sceneCharacters,[]);
 assert.deepEqual(make(['unknown']).sceneCharacters.map(c=>c.id),['kenji','aya']);
});

test('reference ownership allows inherited versions but rejects unrelated keys',()=>{
 const p='users/owner/projects/f0e787d4-8084-44f5-9f45-3888c2e7b256/character-references/';
 const version='f0e787d4-8084-44f5-9f45-3888c2e7b257';
 assert.ok(validCharacterReferenceKey(p+'kenji.png','owner','kenji'));
 assert.ok(validCharacterReferenceKey(p+'kenji--'+version+'.jpg','owner','kenji'));
 assert.ok(!validCharacterReferenceKey(p+'kenji.png','other','kenji'));
 assert.ok(!validCharacterReferenceKey(p+'aya.png','owner','kenji'));
 assert.ok(!validCharacterReferenceKey(p+'../kenji.png','owner','kenji'));
});
test('reference read checks bytes, ownership and saved SHA-256 before use',async()=>{
 const p='users/owner/projects/f0e787d4-8084-44f5-9f45-3888c2e7b256/character-references/kenji.png';
 const png=new Uint8Array(40);png.set([137,80,78,71,13,10,26,10]);png.set([73,72,68,82],12);
 const view=new DataView(png.buffer);view.setUint32(16,720);view.setUint32(20,1280);
 let reads=0;
 const env={MEDIA:{get:async key=>{reads++;assert.equal(key,p);return {size:png.length,arrayBuffer:async()=>png.buffer};}}};
 const c={id:'kenji',character_reference_object_key:p,character_reference_sha256:await imageFingerprint(png),character_reference_mime_type:'image/png'};
 assert.equal(await readCharacterReference(env,c,'other'),null);
 assert.equal(reads,0);
 const saved=await readCharacterReference(env,c,'owner');
 assert.equal(saved.mime,'image/png');
 assert.equal(saved.hash,c.character_reference_sha256);
 assert.equal(await readCharacterReference(env,{...c,character_reference_sha256:'bad'},'owner'),null);
 assert.equal(characterContinuitySnapshot(c).character_reference_sha256,c.character_reference_sha256);
});

test('long multi-character profiles retain a separate identity allocation for every visible cast member',()=>{
 const characters=Array.from({length:5},(_,i)=>({id:'c'+i,name:'Hero'+i,visual_identity:'identity '+i+' '.repeat(1)+'hair '.repeat(100),signature_outfit:'outfit '+i+' '+ 'fabric '.repeat(80),distinctive_features:'feature '+i+' '+ 'details '.repeat(60)}));
 const b=visualBrief({project:{style:'anime'},script:{characters,character_bible:'lore '.repeat(800)},scene:{character_ids:characters.map(c=>c.id),visual_prompt:'Wide shot '+ 'environment '.repeat(100),voiceover:'A shared encounter '+ 'action '.repeat(100)},sceneIndex:0});
 assert.ok(b.prompt.length<=1700);
 assert.match(b.prompt,/Do not swap faces/);
 for(const c of characters)assert.ok(b.prompt.includes(c.name+':'),c.name+' absent');
 const cast=balancedCastPrompt(characters,400);
 assert.ok(cast.length<=400);
 for(const c of characters)assert.ok(cast.includes(c.name+':'));
});
test('group reference selection requires exact visible cast, valid content hash, ownership and related project',()=>{
 const current='f0e787d4-8084-44f5-9f45-3888c2e7b256',parent='f0e787d4-8084-44f5-9f45-3888c2e7b257',other='f0e787d4-8084-44f5-9f45-3888c2e7b258',asset='f0e787d4-8084-44f5-9f45-3888c2e7b259';
 const hash='a'.repeat(64),characters=[{id:'aya'},{id:'kenji'}];
 const make=(project_id,character_ids,scene_number=1,user='owner',extra={})=>({project_id,output_json:JSON.stringify({character_ids,scene_number,object_key:'users/'+user+'/projects/'+project_id+'/visuals/'+asset+'.png',content_sha256:hash,...extra})});
 const invalid=[make(current,['aya'],1),make(current,['aya','kenji','other'],1),make(current,['aya','kenji'],2),make(other,['aya','kenji']),make(parent,['aya','kenji'],1,'other'),make(parent,['aya','kenji'],1,'owner',{content_sha256:null})];
 assert.equal(exactGroupReference(invalid,characters,'owner',[current,parent],2,current),null);
 const ref=exactGroupReference([...invalid,make(parent,['kenji','aya'])],characters,'owner',[current,parent],2,current);
 assert.equal(ref.project_id,parent);assert.equal(ref.sha256,hash);
 assert.deepEqual(ref.character_ids,['aya','kenji']);
});

test('Klein multipart generation explicitly requests a native 9:16 canvas',async()=>{
 const input=portraitInput('Original anime scene');
 const form=await new Response(input.multipart.body,{headers:{'content-type':input.multipart.contentType}}).formData();
 assert.equal(form.get('width'),'576');assert.equal(form.get('height'),'1024');
 assert.equal(form.get('prompt'),'Original anime scene');
 assert.equal(form.get('steps'),null);
 const png=new Uint8Array(40);png.set([137,80,78,71,13,10,26,10]);png.set([73,72,68,82],12);
 const view=new DataView(png.buffer);view.setUint32(16,448);view.setUint32(20,448);
 const reference=portraitInput('Character scene',[png,png]);
 const multi=await new Response(reference.multipart.body,{headers:{'content-type':reference.multipart.contentType}}).formData();
 assert.equal(multi.get('input_image_0').size,40);
 assert.equal(multi.get('input_image_1').size,40);
 assert.throws(()=>portraitInput('Too many',Array(5).fill(png)));
 view.setUint32(16,1024);assert.throws(()=>portraitInput('Oversized',[png]));
 const portrait=portraitInput('Reference',[],true);
 const square=await new Response(portrait.multipart.body,{headers:{'content-type':portrait.multipart.contentType}}).formData();
 assert.equal(square.get('width'),'448');assert.equal(square.get('height'),'448');
});
test('portrait validator accepts supported image headers and refuses square or malformed outputs',()=>{
 const png=(w,h)=>{const b=new Uint8Array(40);b.set([137,80,78,71,13,10,26,10]);b.set([73,72,68,82],12);const v=new DataView(b.buffer);v.setUint32(16,w);v.setUint32(20,h);return b;};
 assert.deepEqual(validatePortraitImage(png(576,1024)),{width:576,height:1024});
 assert.deepEqual(validatePortraitImage(png(720,1280)),{width:720,height:1280});
 assert.throws(()=>validatePortraitImage(png(1024,1024)),/native 9:16/);
 assert.throws(()=>validatePortraitImage(png(768,1344)),/native 9:16/);
 assert.throws(()=>validatePortraitImage(new Uint8Array(40)));
 const jpg=new Uint8Array(40);jpg.set([255,216,255,192,0,17,8,4,0,2,64],0);jpg.set([255,217],38);
 assert.deepEqual(imageDimensions(jpg),{width:576,height:1024});
 const webp=new Uint8Array(40);webp.set([82,73,70,70,32,0,0,0,87,69,66,80,86,80,56,88,10,0,0,0]);webp.set([63,2,0,255,3,0],24);
 assert.deepEqual(validatePortraitImage(webp),{width:576,height:1024});
});

test('equipment timeline preserves default gear and only accepts narrated changes',()=>{
 const cast=[{id:'kenji',name:'Kenji',signature_outfit:'black coat',signature_equipment:'silver sword'}];
 const scenes=[{scene:1,character_ids:['kenji'],voiceover:'Kenji walked into the hall.',equipment_changes:[{character_id:'kenji',field:'outfit',value:'red armor',evidence:'Kenji walked into the hall.'}]},{scene:2,character_ids:['kenji'],voiceover:'Kenji donned a red armor suit.',equipment_changes:[{character_id:'kenji',field:'outfit',value:'red armor',evidence:'Kenji donned a red armor suit.'}]},{scene:3,character_ids:['kenji'],voiceover:'Kenji dropped the silver sword.',equipment_changes:[{character_id:'kenji',field:'equipment',value:'none',evidence:'Kenji dropped the silver sword.'}]},{scene:4,character_ids:['kenji'],voiceover:'He entered the tower.'}];
 const p=planEquipmentContinuity(cast,scenes,null);
 assert.equal(p.scenes[0].character_equipment.kenji.outfit,'black coat');
 assert.equal(p.scenes[1].character_equipment.kenji.outfit,'red armor');
 assert.equal(p.scenes[3].character_equipment.kenji.equipment,'none');
 assert.equal(p.ending_state.kenji.outfit,'red armor');
 assert.equal(p.report.changes.length,2);assert.equal(p.report.warnings.length,1);
 assert.equal(cast[0].signature_outfit,'black coat');
 const next=planEquipmentContinuity(cast,[{scene:1,character_ids:['kenji'],voiceover:'He waited.'}],{equipment_state:p.ending_state});
 assert.deepEqual(next.ending_state,p.ending_state);
});
test('equipment state in a scene replaces baseline outfit in the cast prompt',()=>{
 const c={id:'kenji',name:'Kenji',visual_identity:'black hair',signature_outfit:'old black coat',signature_equipment:'old axe',distinctive_features:'amber eyes'};
 const b=visualBrief({project:{style:'anime'},script:{characters:[c]},scene:{character_ids:['kenji'],visual_prompt:'Kenji stands',voiceover:'Kenji waits.',character_equipment:{kenji:{outfit:'red armor',equipment:'silver sword',condition:'damaged'}}},sceneIndex:0});
 assert.match(b.prompt,/red armor/);assert.match(b.prompt,/silver sword/);assert.doesNotMatch(b.prompt,/old black coat|old axe/);
 assert.equal(normalizeEquipmentState({},c).outfit,'old black coat');
});

test('world continuity preserves established places, remaps aliases, and rejects unknown scene locations',()=>{
 const city={id:'night-city',name:'Night City',architecture:'Gothic towers',landmarks:'Silver clocktower',palette:'blue and gold',layout:'Canal between towers'};
 const p=planWorldContinuity({world_bible:'Different world',world_locations:[{id:'city-v2',name:'Night City',architecture:'Glass skyscrapers'},{id:'dungeon',name:'Dungeon',architecture:'Stone arches'}],scenes:[{scene:1,location_id:'city-v2',location_dna:'untrusted'},{scene:2,location_id:'dungeon'},{scene:3,location_id:'unknown'}]}, {world_bible:'Original fantasy world',world_locations:[city]});
 assert.equal(p.worldBible,'Original fantasy world');
 assert.deepEqual(p.locations[0],normalizeLocationDNA(city));
 assert.equal(p.scenes[0].location_id,'night-city');
 assert.equal(p.scenes[0].location_dna,undefined);
 assert.equal(p.scenes[1].location_id,'dungeon');
 assert.equal(p.scenes[2].location_id,null);
 assert.ok(p.report.warnings.some(w=>w.code==='LOCATION_DNA_RESTORED'));
 assert.ok(p.report.warnings.some(w=>w.code==='UNKNOWN_LOCATION'));
});
test('location lock enters the actual visual prompt without dropping named cast',()=>{
 const characters=Array.from({length:3},(_,i)=>({id:'hero'+i,name:'Hero'+i,visual_identity:'black hair '.repeat(50),signature_outfit:'blue coat '.repeat(30)}));
 const script={characters,world_locations:[{id:'tower',name:'Moon Tower',architecture:'Gothic stone',landmarks:'silver arch',palette:'blue',layout:'spiral stairs'}]};
 const scene={location_id:'tower',character_ids:characters.map(c=>c.id),visual_prompt:'Wide shot '+ 'environment '.repeat(100),voiceover:'They reach the tower '+ 'action '.repeat(100)};
 const brief=visualBrief({project:{style:'anime'},script,scene,sceneIndex:1});
 assert.ok(brief.prompt.length<=1700);
 assert.match(brief.prompt,/Location lock: Moon Tower/);
 for(const c of characters)assert.ok(brief.prompt.includes(c.name+':'));
 assert.match(locationPrompt(script,scene),/silver arch/);
 assert.equal(locationPrompt(script,{location_id:'other'}),'');
});
