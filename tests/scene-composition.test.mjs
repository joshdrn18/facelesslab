import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {shotSize,planComposition,compositionFilter} from '../scripts/scene-composition.mjs';
import {cameraFilter} from '../scripts/native-cinematic-render.mjs';
const portrait={sourceWidth:480,sourceHeight:854,width:480,height:854};
test('composition uses explicit bounded shot types, protects wide and close framing',()=>{
 assert.equal(shotSize({shot_size:'close',visual_prompt:'wide shot'}),'close');
 assert.equal(shotSize({shot_size:'unsafe',visual_prompt:'extreme close-up of a face'}),'detail');
 assert.equal(shotSize({visual_prompt:'establishing shot of a city'}),'establishing');
 const wide=planComposition({shot_size:'establishing'},portrait);
 const action=planComposition({shot_size:'action'},portrait);
 assert.ok(wide.maxZoom<action.maxZoom&&wide.motionScale<action.motionScale);
 const focus=planComposition({focal_point:{x:0,y:1}},portrait);
 assert.equal(focus.anchorX,.35);assert.equal(focus.anchorY,.65);
 assert.equal(planComposition({focal_point:{x:'0.1',y:.5}},portrait).anchor_source,'center');
 assert.throws(()=>compositionFilter(480,854,{fit:'cover',anchorX:2,anchorY:.5}));
});
test('landscape source falls back to full-frame composition without camera crop',()=>{
 const p=planComposition({shot_size:'full'},{sourceWidth:1280,sourceHeight:720,width:480,height:854});
 assert.equal(p.fit,'contain');assert.equal(p.maxZoom,1);
 assert.match(cameraFilter(480,854,24,24,0,'dynamic','push',p),/boxblur/);
 assert.ok(!cameraFilter(480,854,24,24,0,'dynamic','push',p).includes('perspective'));
});
test('real FFmpeg retains both edge markers of a landscape source',()=>{
 const p=planComposition({shot_size:'full'},{sourceWidth:640,sourceHeight:360,width:480,height:854});
 const filter='drawbox=x=0:y=130:w=45:h=100:color=red:t=fill,drawbox=x=595:y=130:w=45:h=100:color=blue:t=fill,'+cameraFilter(480,854,24,24,0,'cinematic','pull',p)+',format=rgb24';
 const raw=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=gray:s=640x360:r=24','-vf',filter,'-filter_threads','1','-frames:v','1','-threads','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{timeout:30000,maxBuffer:2000000});
 assert.equal(raw.length,480*854*3);
 const at=(x,y,c)=>raw[(y*480+x)*3+c];
 assert.ok(at(12,427,0)>at(12,427,2)+100,'left red marker retained');
 assert.ok(at(467,427,2)>at(467,427,0)+100,'right blue marker retained');
});
