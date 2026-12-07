import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { allocateSceneFrames,cameraFilter,buildCaptionAss,renderCinematic,sceneDirection,transitionFrames,AUDIO_MASTER_FILTER,sceneMotion,sceneGrade } from '../scripts/native-cinematic-render.mjs';

test('scene frames cover exact total without gaps or rounding drift',()=>{
  for(const fps of [24,30]){
    const frames=allocateSceneFrames([3,7,11,2,9],23.417,fps);
    assert.equal(frames.reduce((a,b)=>a+b,0),Math.round(23.417*fps));
    assert.ok(frames.every(f=>f>0));
  }
  assert.throws(()=>allocateSceneFrames([1,0],5));
});
test('camera path oversamples and renders exactly the allotted frames',()=>{
  const filter=cameraFilter(720,1280,30,90,0);
  assert.match(filter,/scale=2880:5120/);
  assert.match(filter,/format=yuv444p,zoompan/);
  assert.match(filter,/:d=90:s=720x1280:fps=30/);
  assert.ok(!cameraFilter(720,1280,30,90,0,'off').includes('zoompan'));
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
    const result=await renderCinematic({scenes:images.map((imagePath,i)=>({imagePath,weight:1,camera_direction:i===0?'hold':'pull',transition:i===0?'fade to black':'cut'})),voicePath:voice,cues:[{start:0,end:1,text:'First scene'},{start:1,end:2,text:'Second scene'}],outputPath:out,quality:480,fps:24});
    assert.equal(result.frames,48);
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
 assert.ok(!cameraFilter(720,1280,30,90,0,'cinematic','hold').includes('zoompan'));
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
