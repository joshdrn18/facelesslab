import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {atmosphereMood,atmospherePlan,atmosphereFilter} from '../scripts/scene-atmosphere.mjs';
const args={scene:{visual_prompt:'floating dust in abandoned ruins'},index:0,width:480,height:854,fps:24,frames:96};
test('atmosphere is opt-in by scene context, deterministic and disabled for short shots',()=>{
 assert.equal(atmosphereMood({visual_prompt:'clear afternoon'}),'none');
 assert.equal(atmosphereMood({visual_prompt:'falling snow'}),'snow');
 assert.equal(atmosphereMood({atmosphere:'none',visual_prompt:'embers'}),'none');
 assert.equal(atmosphereMood({atmosphere:'unsafe filter',visual_prompt:'firelight'}),'embers');
 const a=atmospherePlan(args),b=atmospherePlan(args);
 assert.deepEqual(a,b);assert.equal(a.mood,'dust');assert.equal(a.particles.length,9);
 assert.equal(atmosphereFilter(atmospherePlan({...args,enabled:false})),'');
 assert.equal(atmosphereFilter(atmospherePlan({...args,frames:24})),'');
 assert.throws(()=>atmospherePlan({...args,index:30}));
});
test('particles stay in side regions with bounded opacity and preserve subtitle space',()=>{
 for(const mood of ['dust','embers','snow','magic','mist']){
  const p=atmospherePlan({...args,scene:{atmosphere:mood},frames:24*180});
  for(const q of p.particles){
   assert.ok(q.alpha>=0&&q.alpha<=.18);
   assert.ok(Math.max(q.y0,q.y1)+q.size*3<=args.height*.72);
   assert.ok((q.x0<args.width*.22&&q.x1<args.width*.22)||(q.x0>args.width*.78&&q.x1>args.width*.78));
  }
  assert.match(atmosphereFilter(p),/^drawtext=/);
 }
 const invalid=atmospherePlan(args);invalid.particles[0].alpha=1;
 assert.throws(()=>atmosphereFilter(invalid));
});
test('actual FFmpeg produces moving atmospheric detail without changing lower subtitle region',()=>{
 const plan=atmospherePlan({...args,scene:{atmosphere:'embers'}});
 // Sample exact input frames: fps=1 can select a later frame for timestamp zero.
 const select="select='eq(n,0)+eq(n,24)+eq(n,48)+eq(n,95)',format=gray";
 const capture=vf=>execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=black:s=480x854:r=24:d=4','-vf',vf,'-filter_threads','1','-fps_mode','passthrough','-frames:v','4','-threads','1','-f','rawvideo','-pix_fmt','gray','pipe:1'],{timeout:30000,maxBuffer:2000000});
 const raw=capture(atmosphereFilter(plan)+','+select),baseline=capture(select);
 const bytes=480*854;assert.equal(raw.length,bytes*4);assert.equal(baseline.length,raw.length);
 const first=raw.subarray(0,bytes),middle=raw.subarray(bytes,2*bytes),later=raw.subarray(2*bytes,3*bytes),last=raw.subarray(3*bytes,4*bytes);
 assert.deepEqual(first,baseline.subarray(0,bytes),'particles fade in from zero');
 assert.deepEqual(last,baseline.subarray(3*bytes,4*bytes),'particles fade out to zero');
 let motion=0,lit=0;
 for(let i=0;i<bytes;i++){
  if(Math.abs(middle[i]-baseline[bytes+i])>5)lit++;
  if(Math.abs(middle[i]-later[i])>5)motion++;
 }
 assert.ok(lit>0,'overlay rendered');assert.ok(motion>0,'particles move');
 for(let n=0;n<4;n++)for(let y=700;y<854;y++)for(let x=0;x<480;x++){const i=n*bytes+y*480+x;assert.equal(raw[i],baseline[i]);}
});

test('close-up shots use fewer and fainter particles without changing timing',()=>{
 const wide=atmospherePlan({...args,scene:{atmosphere:'embers',shot_size:'full'}});
 const close=atmospherePlan({...args,scene:{atmosphere:'embers',shot_size:'close'}});
 assert.equal(wide.particles.length,12);assert.equal(close.particles.length,6);
 assert.equal(close.detail_protection,true);
 assert.equal(close.frames,wide.frames);
 for(let i=0;i<close.particles.length;i++)assert.ok(close.particles[i].alpha<wide.particles[i].alpha);
 assert.doesNotThrow(()=>atmosphereFilter(close));
 assert.equal(atmospherePlan({...args,scene:{atmosphere:'mist',visual_prompt:'Extreme close-up'}}).detail_protection,true);
});
