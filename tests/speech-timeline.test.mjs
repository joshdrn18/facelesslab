import test from 'node:test';
import assert from 'node:assert/strict';
import { validatedCueWords,speechAlignedWeights } from '../scripts/speech-timeline.mjs';
import { buildCaptionAss,captionLayout,formatCaptionLayout } from '../scripts/native-cinematic-render.mjs';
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

test('multiword canonical alias retains verified timing without invented internal boundaries',()=>{
 const grouped=[{start:0,end:2,text:'Dark Knight rises',words:[{word:'Dark Knight',start:.1,end:.9},{word:'rises',start:1,end:1.8}]},{start:2,end:4,text:'The gate opens',words:[{word:'The',start:2.1,end:2.3},{word:'gate',start:2.4,end:2.8},{word:'opens',start:3,end:3.8}]}];
 const weights=speechAlignedWeights([{voiceover:'Dark Knight rises'},{voiceover:'The gate opens'}],grouped,4);
 assert.ok(Math.abs(weights[0]-1.95)<1e-9&&Math.abs(weights[1]-2.05)<1e-9);
 assert.equal(speechAlignedWeights([{voiceover:'Dark'},{voiceover:'Knight rises The gate opens'}],grouped,4),null);
});

test('mobile caption wrapping and scale stay stable while highlight changes',()=>{
 const layout=captionLayout(['The','ancient','kingdom','finally','awakens']);
 assert.ok(layout.split>0);
 const strip=value=>value.replace(/\{[^}]*\}/g,'');
 assert.equal(strip(formatCaptionLayout(layout,0)),strip(formatCaptionLayout(layout,3)));
 assert.ok(formatCaptionLayout(layout).includes('\\N'));
 assert.equal(captionLayout(['Hello','world']).split,-1);
 assert.ok(captionLayout(['X'.repeat(50)]).scale<100);
 assert.ok(!formatCaptionLayout(captionLayout(['{\\pos(0,0)}'])).includes('{\\pos'));
});
