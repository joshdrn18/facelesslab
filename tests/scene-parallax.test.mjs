import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {parallaxGraph,validateForeground} from '../scripts/scene-parallax.mjs';
import {renderCinematic} from '../scripts/native-cinematic-render.mjs';

const w=480,h=854;
function png(path,kind){
  const rgba=Buffer.alloc(w*h*4);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const i=(y*w+x)*4;
    if(kind==='background'){
      const green=x>=60&&x<120&&y>=180&&y<240;
      rgba[i]=20;rgba[i+1]=green?220:20;rgba[i+2]=20;rgba[i+3]=255;
    }else if(kind==='foreground'&&x>=195&&x<285&&y>=360&&y<480){
      rgba[i]=235;rgba[i+1]=20;rgba[i+2]=20;rgba[i+3]=255;
    }
  }
  execFileSync('ffmpeg',['-v','error','-y','-f','rawvideo','-pixel_format','rgba','-video_size',w+'x'+h,'-i','pipe:0','-frames:v','1','-threads','1',path],{input:rgba,timeout:30000});
}
test('parallax accepts only bounded motion and exact portrait geometry',()=>{
  const graph=parallaxGraph({width:w,height:h,fps:24,frames:48});
  assert.match(graph,/overlay=x=/);
  assert.match(graph,/format=yuva444p/);
  assert.match(graph,/scale=960:1708/);
  assert.throws(()=>parallaxGraph({width:w,height:720,fps:24,frames:48}));
  assert.throws(()=>parallaxGraph({width:w,height:h,fps:24,frames:48,direction:'unsafe'}));
});
test('real layered video preserves alpha and moves near plane more than far plane',{timeout:180000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'faceless-depth-'));
  try{
    const bg=join(dir,'bg.png'),fg=join(dir,'fg.png'),empty=join(dir,'empty.png'),voice=join(dir,'voice.wav'),out=join(dir,'out.mp4');
    png(bg,'background');png(fg,'foreground');png(empty,'empty');
    assert.equal(validateForeground(fg,w,h).safe_edges,true);
    assert.throws(()=>validateForeground(bg,w,h));
    assert.throws(()=>validateForeground(empty,w,h));
    execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','sine=frequency=440:duration=2',voice]);
    const report=await renderCinematic({scenes:[{imagePath:bg,foregroundPath:fg,layeredBackground:true,weight:1,camera_direction:'track-left'}],voicePath:voice,cues:[],outputPath:out,quality:w,fps:24});
    assert.equal(report.frames,48);
    assert.equal(report.depth.layered_scenes,1);
    const sw=240,sh=427,bytes=sw*sh*3;
    const raw=execFileSync('ffmpeg',['-v','error','-i',out,'-vf','scale=240:427,format=rgb24','-threads','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{timeout:30000,maxBuffer:24*1024*1024});
    assert.equal(raw.length/bytes,48);
    function centroid(frame,channel){
      let sum=0,moment=0;
      for(let y=0;y<sh;y++)for(let x=0;x<sw;x++){
        const i=frame*bytes+(y*sw+x)*3;
        const val=raw[i+channel]-Math.max(raw[i+(channel+1)%3],raw[i+(channel+2)%3]);
        if(val>75){sum+=val;moment+=val*x;}
      }
      assert.ok(sum>1000,'authored layer remains visible');
      return moment/sum;
    }
    const near=centroid(47,0)-centroid(0,0),far=centroid(47,1)-centroid(0,1);
    assert.ok(far>0.2,'far plane actually moves: '+far);
    assert.ok(near>far+2,'foreground moves faster: '+JSON.stringify({near,far}));
    const steps=Array.from({length:47},(_,i)=>centroid(i+1,0)-centroid(i,0));
    assert.ok(steps.every(v=>v>=-.35&&v<1.3),'foreground motion remains smooth: '+JSON.stringify(steps));
  }finally{await rm(dir,{recursive:true,force:true});}
});
