import test from 'node:test';
import assert from 'node:assert/strict';
import { validatedCueWords,speechAlignedWeights } from '../scripts/speech-timeline.mjs';
import { buildCaptionAss } from '../scripts/native-cinematic-render.mjs';
const cues=[{start:0,end:1.2,text:'The alarm',words:[{word:'The',start:.1,end:.3},{word:'alarm',start:.4,end:1}]},{start:1.3,end:3.8,text:'Kenji runs',words:[{word:'Kenji',start:1.5,end:2.1},{word:'runs',start:2.2,end:3.5}]}];
test('valid real word timing aligns cuts at actual speech boundary',()=>{
 assert.deepEqual(speechAlignedWeights([{voiceover:'The alarm'},{voiceover:'Kenji runs'}],cues,4),[1.25,2.75]);
});
test('changed text or missing timestamps cannot be treated as aligned',()=>{
 assert.equal(validatedCueWords({...cues[0],text:'The door'},4),null);
 assert.equal(speechAlignedWeights([{voiceover:'The alarm'},{voiceover:'He runs'}],cues,4),null);
 assert.equal(speechAlignedWeights([{voiceover:'The alarm'},{voiceover:'Kenji runs'}],cues.map(({words,...c})=>c),4),null);
});
test('invalid or overlapping timestamps fail closed',()=>{
 assert.equal(validatedCueWords({...cues[0],words:[{word:'The',start:.1,end:.7},{word:'alarm',start:.4,end:1}]},4),null);
});
test('real word highlights follow measured starts and ends',()=>{
 const ass=buildCaptionAss(cues,4,720,1280);
 assert.match(ass,/Dialogue: 0,0:00:00.10,0:00:00.30/);
 assert.match(ass,/Dialogue: 0,0:00:00.40,0:00:01.00/);
 assert.ok(ass.includes(String.raw`{\c&H00D7FF&}The{\c&HFFFFFF&}`));
});
