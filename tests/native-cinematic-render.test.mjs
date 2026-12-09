import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { planSoundDesign,synthesizeSoundWav,speechIntervals } from '../scripts/sound-design.mjs';
import { allocateSceneFrames,cameraFilter,cameraTravel,buildCaptionAss,renderCinematic,sceneDirection,transitionFrames,AUDIO_MASTER_FILTER,sceneMotion,sceneGrade,planEditorialPacing } from '../scripts/native-cinematic-render.mjs';

test('scene frames cover exact total without gaps or rounding drift',()=>{
  for(const fps of [24,30]){
    const frames=allocateSceneFrames([3,7,11,2,9],23.417,fps);
    assert.equal(frames.reduce((a,b)=>a+b,0),Math.round(23.417*fps));
    assert.ok(frames.every(f=>f>0));
  }
  assert.throws(()=>allocateSceneFrames([1,0],5));
});
test('camera path uses continuous cubic transforms',()=>{
  const filter=cameraFilter(720,1280,30,90,0);
  assert.match(filter,/scale=720:1280/);
  assert.match(filter,/format=yuv444p,perspective/);
  assert.match(filter,/sense=source:eval=frame:interpolation=cubic/);
  assert.ok(!filter.includes('zoompan'));
  assert.ok(!cameraFilter(720,1280,30,90,0,'off').includes('perspective'));
});
test('fractional tracking is monotonic without large per-frame jumps',{timeout:90000},()=>{
  const w=480,h=854,frames=48;
  const filter="drawbox=x=220:y=400:w=40:h=40:color=white:t=fill,"+cameraFilter(w,h,24,frames,0,'cinematic','track-left')+",format=gray";
  const raw=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=black:s='+w+'x'+h+':r=24','-vf',filter,'-filter_threads','1','-frames:v',String(frames),'-threads','1','-f','rawvideo','-pix_fmt','gray','pipe:1'],{timeout:80000,maxBuffer:32*1024*1024});
  assert.equal(raw.length,w*h*frames);
  const centers=[];
  for(let n=0;n<frames;n++){
    let sum=0,moment=0;
    for(let y=350;y<480;y++)for(let x=160;x<320;x++){
      const v=raw[n*w*h+y*w+x];
      sum+=v;moment+=v*x;
    }
    assert.ok(sum>10000);
    centers.push(moment/sum);
  }
  const steps=centers.slice(1).map((x,i)=>x-centers[i]);
  assert.ok(centers.at(-1)-centers[0]>3,'camera actually moved');
  assert.ok(steps.every(d=>d>=-.15&&d<1.5),'no backward or large positional jumps: '+JSON.stringify(steps));
  assert.ok(steps.some(d=>d>.02&&d<.8),'subpixel movement present');
});
test('caption timing clamps to audio and neutralizes ASS overrides',()=>{
  const ass=buildCaptionAss([{start:-1,end:3,text:'Hello {\\pos(0,0)} world'}],2,480,854);
  assert.match(ass,/Dialogue: 0,0:00:00.00,0:00:02.00/);
  assert.ok(!ass.includes('{\\pos'));
});
test('native FFmpeg produces a decodable portrait MP4 with audio and captions', {timeout:120000}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'faceless-render-test-'));
  try{
    const images=['red','blue'].map((c,i)=>{
      const p=join(dir,'image-'+i+'.png');
      execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','color=c='+c+':s=640x800','-frames:v','1','-threads','1',p]);
      return p;
    });
    const voice=join(dir,'voice.wav'),out=join(dir,'result.mp4');
    execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','sine=frequency=440:duration=2',voice]);
    const result=await renderCinematic({scenes:images.map((imagePath,i)=>({imagePath,weight:i===0?3:1,visual_prompt:i===0?'A thunderclap':'Quiet sky',camera_direction:i===0?'hold':'pull',transition:i===0?'fade to black':'cut'})),voicePath:voice,cues:[{start:0,end:1,text:'First scene'},{start:1,end:2,text:'Second scene'}],outputPath:out,quality:480,fps:24,soundDesign:true});
    assert.equal(result.sound_design.mixed,true);
    assert.equal(result.sound_design.ducking,'speech-sidechain');
    assert.equal(result.sound_design.events.length,1);
    assert.equal(result.frames,48);
    assert.equal(result.editorial.scenes.reduce((n,s)=>n+s.frames,0),48);
    assert.equal(result.editorial.scenes[0].shot,'hold');
    assert.equal(result.grading.profile,'source-aware-color-v3');
    assert.equal(result.grading.source_tones.length,2);
    assert.ok(result.grading.source_tones.every(t=>t.tone&&Number.isFinite(t.tone.mean)));
    assert.equal(result.width,480);
    assert.equal(result.height,854);
    assert.ok((await stat(out)).size>1000);
    const p=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-count_frames','-show_entries','stream=nb_read_frames','-of','json',out],{encoding:'utf8'}));
    assert.equal(Number(p.streams[0].nb_read_frames),48);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('storyboard selects bounded camera direction and explicit dip',()=>{
 assert.deepEqual(sceneDirection({visual_prompt:'Wide shot of the city',transition:'fade to black'},0),{shot:'pull',transition:'dip'});
 assert.equal(sceneDirection({camera_direction:'hold',visual_prompt:'close-up'},0).shot,'hold');
 assert.equal(sceneDirection({camera_direction:'untrusted filter',transition:'unsafe filter'},1).transition,'cut');
 assert.ok(!cameraFilter(720,1280,30,90,0,'cinematic','hold').includes('perspective'));
});
test('transition duration preserves short scenes',()=>{
 assert.equal(transitionFrames(1,30),0);
 assert.equal(transitionFrames(4,30),0);
 assert.equal(transitionFrames(120,30),5);
});
test('caption fade is generated internally and audio mastering target is bounded',()=>{
 const ass=buildCaptionAss([{start:0,end:1,text:'Caption'}],1,720,1280);
 assert.ok(ass.includes(String.raw`{\fad(70,70)}`));
 assert.equal(AUDIO_MASTER_FILTER,'loudnorm=I=-16:TP=-1.5:LRA=7,aresample=48000');
});

test('camera pacing changes motion strength without changing scene length',()=>{
 assert.equal(sceneMotion({visual_prompt:'Running chase'},150,30,'cinematic'),'dynamic');
 assert.equal(sceneMotion({visual_prompt:'Quiet intimate moment'},150,30,'cinematic'),'gentle');
 assert.equal(sceneMotion({visual_prompt:'Running chase'},30,30,'cinematic'),'gentle');
 assert.equal(sceneMotion({visual_prompt:'Running chase'},150,30,'off'),'off');
 assert.match(sceneGrade('anime'),/saturation=1.035/);
});
test('caption emphasis uses internal ASS tags without trusting external markup',()=>{
 const ass=buildCaptionAss([{start:0,end:1,text:'The hidden station'}],1,720,1280);
 assert.ok(ass.includes(String.raw`{\c&H00D7FF&}hidden{\c&HFFFFFF&}`));
});

test('procedural sound effects are deterministic, bounded and silent outside planned events',()=>{
 const plan=planSoundDesign([{visual_prompt:'A thunderclap'},{visual_prompt:'Quiet hall'},{visual_prompt:'Howling wind'}],[60,60,90],30);
 assert.equal(plan.events.length,2);
 assert.equal(plan.events[1].start,4.15);
 const a=synthesizeSoundWav(plan),b=synthesizeSoundWav(plan),view=new DataView(a.buffer);
 assert.deepEqual(a,b);
 assert.equal(view.getUint32(24,true),48000);
 assert.equal(view.getUint32(40,true),a.length-44);
 let peak=0;
 for(let i=44;i<a.length;i+=2)peak=Math.max(peak,Math.abs(view.getInt16(i,true)));
 assert.ok(peak>0&&peak<=2622);
 assert.equal(view.getInt16(44,true),0);
 assert.equal(view.getInt16(44+48000*3*2,true),0);
 assert.deepEqual(planSoundDesign([{visual_prompt:'Quiet hall'}],[60],30).events,[]);
});

test('editorial planner preserves speech timing and explicit camera choices',()=>{
 const scenes=[{visual_prompt:'A mysterious door'},{visual_prompt:'Quiet grief'},{visual_prompt:'A battle',camera_direction:'hold'},{visual_prompt:'The city sleeps'}];
 const frames=[90,60,120,90];
 const plan=planEditorialPacing(scenes,frames,30,'cinematic');
 assert.deepEqual(plan.map(s=>s.frames),frames);
 assert.deepEqual(plan.map(s=>s.start_frame),[0,90,150,270]);
 assert.deepEqual(plan.map(s=>s.role),['hook','breather','action','closing']);
 assert.deepEqual(plan.map(s=>s.shot),['push','hold','hold','pull']);
 assert.ok(planEditorialPacing(scenes,frames,30,'off').every(s=>s.shot==='hold'&&s.motion==='off'));
 assert.throws(()=>planEditorialPacing(scenes,[90],30,'cinematic'));
});

test('camera travel is duration aware and bounded at 24 and 30 fps',()=>{
 for(const fps of [24,30]){
  const plan=(seconds,mode='cinematic')=>cameraTravel({fps,frames:Math.round(seconds*fps)+1,mode,direction:'track-left'});
  assert.equal(plan(.25).hold,true);
  assert.ok(plan(.6).pan<plan(2).pan);
  assert.ok(plan(2,'gentle').pan<plan(2,'dynamic').pan);
  for(const [mode,limit] of [['gentle',.020],['cinematic',.034],['dynamic',.044]])for(const seconds of [.5,.7,1,2,5,10]){
   const p=plan(seconds,mode);
   assert.ok(p.peakTrackSpeed<=limit+1e-9,JSON.stringify(p));
   assert.ok(p.peakZoomSpeed<=limit+1e-9,JSON.stringify(p));
  }
  assert.ok(!cameraFilter(480,854,fps,6,0,'dynamic','push').includes('perspective'));
 }
 assert.throws(()=>cameraTravel({fps:25,frames:30}));
});

test('foley uses verified speech intervals conservatively and preserves scene timing',()=>{
 const scenes=[{visual_prompt:'A thunderclap'}],frames=[120],fps=30;
 const silent=planSoundDesign(scenes,frames,fps,[{start:2,end:3,text:'Later'}]);
 const talking=planSoundDesign(scenes,frames,fps,[{start:0,end:1,text:'Now'}]);
 const unknown=planSoundDesign(scenes,frames,fps,[{start:1,end:0}]);
 assert.equal(silent.events[0].start,talking.events[0].start);
 assert.equal(silent.events[0].duration,talking.events[0].duration);
 assert.equal(silent.events[0].gain,1);
 assert.equal(talking.events[0].gain,.55);
 assert.equal(unknown.events[0].gain,.65);
 assert.equal(unknown.events[0].speech_overlap,null);
 const peak=plan=>{const b=synthesizeSoundWav(plan),v=new DataView(b.buffer);let p=0;for(let i=44;i<b.length;i+=2)p=Math.max(p,Math.abs(v.getInt16(i,true)));return p;};
 assert.ok(peak(talking)<peak(silent));
 assert.throws(()=>synthesizeSoundWav({...talking,events:[{...talking.events[0],gain:2}]}));
 const [[a,b]]=speechIntervals([{start:1,end:2,text:'Hello',words:[{start:1.2,end:1.4,word:'Hello'}]}],4);assert.ok(Math.abs(a-1.12)<1e-8&&Math.abs(b-1.52)<1e-8);
});
