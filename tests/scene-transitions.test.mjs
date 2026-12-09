import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {planTransitions,transitionGraph} from '../scripts/scene-transitions.mjs';

test('editorial transitions are bounded, explicit or opt-in contextual, and respect short scenes',()=>{
 const scenes=[{transition:'dissolve'},{transition:'auto'},{visual_prompt:'portal reveal',transition:'unsafe'},{}];
 assert.deepEqual(planTransitions(scenes,[90,90,90,90],30),[{boundary:1,kind:'dissolve',frames:7},{boundary:2,kind:'reveal',frames:8},{boundary:3,kind:'cut',frames:0}]);
 assert.deepEqual(planTransitions([{transition:'dip'},{}],[8,90],30),[{boundary:1,kind:'cut',frames:0}]);
 assert.throws(()=>transitionGraph({kind:'unsafe',frames:7,previousFrames:90,currentFrames:90,fps:30}));
});
for(const kind of ['dissolve','reveal'])test('actual '+kind+' preserves frame count and reaches the next shot',()=>{
 const w=64,h=64,fps=24,previousFrames=24,currentFrames=24,frames=6;
 const graph=transitionGraph({kind,frames,previousFrames,currentFrames,fps});
 const raw=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=red:s=64x64:r=24:d=1','-f','lavfi','-i','color=blue:s=64x64:r=24:d=1','-filter_complex_threads','1','-filter_complex',graph,'-map','[v]','-frames:v','24','-threads','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{timeout:30000,maxBuffer:500000});
 const bytes=w*h*3;
 assert.equal(raw.length,bytes*currentFrames);
 const at=(frame,x,y,c)=>raw[frame*bytes+(y*w+x)*3+c];
 assert.ok(at(0,32,32,0)>180&&at(0,32,32,2)<50,'starts with outgoing shot');
 assert.ok(at(10,32,32,2)>180&&at(10,32,32,0)<50,'reaches incoming shot');
 if(kind==='dissolve')assert.ok(at(2,32,32,0)>50&&at(2,32,32,2)>50,'middle contains both colors');
 else assert.ok(at(2,8,32,2)>at(2,56,32,2),'reveal advances across frame');
});

test('automatic transitions protect action momentum and keep explicit direction',()=>{
 assert.equal(planTransitions([{}, {visual_prompt:'Flashback to childhood'}],[90,90],30)[0].kind,'dissolve');
 assert.equal(planTransitions([{visual_prompt:'A battle'}, {visual_prompt:'Portal reveal'}],[90,90],30)[0].kind,'cut');
 assert.equal(planTransitions([{transition:'reveal',visual_prompt:'A battle'},{}],[90,90],30)[0].kind,'reveal');
 assert.equal(planTransitions([{transition:'cut'}, {visual_prompt:'Flashback'}],[90,90],30)[0].kind,'cut');
});

test('directional reveals accept a bounded storyboard vocabulary',()=>{
 for(const direction of ['left','right','up','down']){
  assert.deepEqual(planTransitions([{transition:'soft reveal '+direction},{}],[90,90],30)[0],{boundary:1,kind:'reveal',frames:8,direction});
 }
 assert.equal(planTransitions([{transition:'reveal invalid'},{}],[90,90],30)[0].kind,'cut');
 assert.throws(()=>transitionGraph({kind:'reveal',frames:6,previousFrames:24,currentFrames:24,fps:24,direction:'invalid'}));
});
for(const direction of ['left','right','up','down'])test('real feathered '+direction+' reveal preserves endpoints and timing',()=>{
 const fps=24,frames=6,w=64,h=64;
 const graph=transitionGraph({kind:'reveal',direction,frames,previousFrames:24,currentFrames:24,fps});
 const raw=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=red:s=64x64:r=24:d=1','-f','lavfi','-i','color=blue:s=64x64:r=24:d=1','-filter_complex_threads','1','-filter_complex',graph,'-map','[v]','-frames:v','24','-threads','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{timeout:30000,maxBuffer:500000});
 const bytes=w*h*3;
 assert.equal(raw.length,bytes*24);
 const blue=(f,x,y)=>raw[f*bytes+(y*w+x)*3+2];
 const red=(f,x,y)=>raw[f*bytes+(y*w+x)*3];
 const [leading,trailing]={right:[[8,32],[56,32]],left:[[56,32],[8,32]],down:[[32,8],[32,56]],up:[[32,56],[32,8]]}[direction];
 assert.ok(blue(2,...leading)>blue(2,...trailing)+50);
 for(const p of [leading,trailing,[32,32]]){
  assert.ok(red(0,...p)>180&&blue(0,...p)<50);
  assert.ok(blue(5,...p)>180&&red(5,...p)<50);
 }
});
