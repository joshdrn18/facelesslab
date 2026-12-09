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
test('landscape source uses inset motion while static framing remains unchanged',()=>{
 const p=planComposition({shot_size:'full'},{sourceWidth:1280,sourceHeight:720,width:480,height:854});
 assert.equal(p.fit,'contain');assert.equal(p.maxZoom,1.045);
 assert.match(cameraFilter(480,854,24,24,0,'dynamic','push',p),/boxblur/);
 assert.ok(cameraFilter(480,854,24,24,0,'dynamic','push',p).includes('perspective'));
 assert.ok(!cameraFilter(480,854,24,24,0,'off','push',p).includes('perspective'));
 assert.ok(!cameraFilter(480,854,24,24,0,'dynamic','hold',p).includes('perspective'));
});
test('real FFmpeg retains both edge markers of a landscape source',()=>{
 const p=planComposition({shot_size:'full'},{sourceWidth:640,sourceHeight:360,width:480,height:854});
 const filter='drawbox=x=0:y=130:w=45:h=100:color=red:t=fill,drawbox=x=595:y=130:w=45:h=100:color=blue:t=fill,'+cameraFilter(480,854,24,24,0,'off','pull',p)+',format=rgb24';
 const raw=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=gray:s=640x360:r=24','-vf',filter,'-filter_threads','1','-frames:v','1','-threads','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{timeout:30000,maxBuffer:2000000});
 assert.equal(raw.length,480*854*3);
 const at=(x,y,c)=>raw[(y*480+x)*3+c];
 assert.ok(at(12,427,0)>at(12,427,2)+100,'left red marker retained');
 assert.ok(at(467,427,2)>at(467,427,0)+100,'right blue marker retained');
});

test('moving contained source retains both edge markers and changes framing smoothly',()=>{
 const w=480,h=854,frames=48;
 const p=planComposition({shot_size:'medium'},{sourceWidth:640,sourceHeight:360,width:w,height:h});
 const filter='drawbox=x=0:y=130:w=45:h=100:color=red:t=fill,drawbox=x=595:y=130:w=45:h=100:color=blue:t=fill,'+cameraFilter(w,h,24,frames,0,'cinematic','push',p)+",select='eq(n,0)+eq(n,12)+eq(n,24)+eq(n,36)+eq(n,47)',format=rgb24";
 const raw=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=gray:s=640x360:r=24','-vf',filter,'-filter_threads','1','-fps_mode','passthrough','-frames:v','5','-threads','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{timeout:60000,maxBuffer:7000000});
 const bytes=w*h*3;assert.equal(raw.length,bytes*5);
 const markers=[];
 for(let n=0;n<5;n++){
  let red=0,blue=0,rx=0,bx=0;
  for(let y=410;y<445;y++)for(let x=0;x<w;x++){
   const k=n*bytes+(y*w+x)*3,r=raw[k],g=raw[k+1],b=raw[k+2];
   if(r>g+100&&r>b+100){red++;rx+=x;}
   if(b>g+100&&b>r+100){blue++;bx+=x;}
  }
  assert.ok(red>500&&blue>500,'both edge markers remain visible');
  markers.push(bx/blue-rx/red);
 }
 assert.ok(markers.at(-1)>markers[0]+3,'camera push changes edge separation');
 assert.ok(markers.slice(1).every((v,i)=>v>=markers[i]-.5),'no significant reverse motion');
});

test('shot-aware composition accounts for initial crop plus animated zoom',()=>{
 const geometry={sourceWidth:530,sourceHeight:854,width:480,height:854};
 const close=planComposition({shot_size:'close'},geometry);
 const detail=planComposition({shot_size:'detail'},geometry);
 const action=planComposition({shot_size:'action'},geometry);
 assert.equal(close.fit,'contain');
 assert.equal(detail.fit,'contain');
 assert.equal(action.fit,'cover');
 assert.ok(action.worst_axis_retained>=action.minimum_axis_retained);
 const medium=planComposition({shot_size:'medium'},{...geometry,sourceWidth:550});
 assert.equal(medium.fit,'cover');
 assert.ok(medium.maxZoom<1.10);
 assert.ok(medium.worst_axis_retained>=medium.minimum_axis_retained);
 assert.equal(planComposition({shot_size:'action',focal_point:{x:.95,y:.5}},geometry).fit_reason,'edge_focal_point');
 for(const size of ['establishing','full','medium','close','detail','action']){
  for(const sourceWidth of [400,480,500,530,640,854,1200]){
   const p=planComposition({shot_size:size},{...geometry,sourceWidth});
   assert.ok(p.maxZoom>=1.035&&p.maxZoom<=1.12);
   assert.ok(p.worst_axis_retained>=p.minimum_axis_retained);
  }
 }
});
