import test from 'node:test';
import assert from 'node:assert/strict';
import { visualBrief,imageMime,imageFingerprint } from '../src/index.js';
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
