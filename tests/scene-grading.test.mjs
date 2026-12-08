import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {gradeMood,planSceneGrades,gradingFilter,measureSourceTone,refineSourceGrade} from '../scripts/scene-grading.mjs';
test('lighting selection accepts only known profiles and safe inferred cues',()=>{
 assert.equal(gradeMood({lighting_mood:'warm',visual_prompt:'night'}),'warm');
 assert.equal(gradeMood({lighting_mood:'eq=brightness=5',visual_prompt:'moonlit night'}),'twilight');
 assert.equal(gradeMood({visual_prompt:'ominous battle'}),'tension');
 assert.equal(gradeMood({visual_prompt:'unknown location'}),'neutral');
});
test('grades preserve bounded values and adjacent shots influence the look',()=>{
 const scenes=[{lighting_mood:'warm'},{lighting_mood:'twilight'},{lighting_mood:'daylight'}];
 const grades=planSceneGrades(scenes);
 assert.equal(grades.length,3);
 assert.ok(grades[0].warmth>grades[1].warmth);
 assert.ok(Math.abs(grades[0].warmth-grades[1].warmth)<.048);
 assert.notEqual(grades[1].warmth,planSceneGrades([{lighting_mood:'twilight'}])[0].warmth);
 for(const g of grades)assert.match(gradingFilter(g),/colorbalance=.*:pl=1$/);
 assert.throws(()=>gradingFilter({...grades[0],brightness:1}));
 assert.throws(()=>planSceneGrades([]));
});
test('actual FFmpeg grades neutral midtones without excessive clipping',()=>{
 const [warm,cool]=planSceneGrades([{lighting_mood:'warm'},{lighting_mood:'twilight'}]);
 function render(g){
  return execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=gray:s=128x128','-vf',gradingFilter(g)+',format=rgb24','-filter_threads','1','-frames:v','1','-threads','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{timeout:30000,maxBuffer:100000});
 }
 const a=render(warm),b=render(cool);
 assert.equal(a.length,128*128*3);
 assert.equal(b.length,a.length);
 assert.ok(a[0]-a[2]>b[0]-b[2],'warm profile shifts red relative to blue');
 assert.ok([...a,...b].every(v=>v>70&&v<190),'no excessive midtone clipping');
});

test('source tone refinement is conservative and protects intentional shadow scenes',()=>{
 const raw=Uint8Array.from({length:256},(_,i)=>i<128?20:100);
 const tone=measureSourceTone(raw);
 assert.deepEqual(tone,{mean:60,p10:20,p90:100});
 const grade=planSceneGrades([{lighting_mood:'neutral'}])[0];
 const refined=refineSourceGrade(grade,tone);
 assert.equal(refined.adjustment,'shadow-lift');
 assert.ok(refined.grade.brightness>grade.brightness);
 assert.doesNotThrow(()=>gradingFilter(refined.grade));
 const night=planSceneGrades([{lighting_mood:'twilight'}])[0];
 assert.equal(refineSourceGrade(night,tone).adjustment,'preserved');
 assert.equal(refineSourceGrade(grade,{mean:220,p10:160,p90:250}).adjustment,'highlight-restraint');
 assert.equal(refineSourceGrade(grade,{mean:8,p10:8,p90:8}).adjustment,'low-detail-preserved');
 assert.equal(refineSourceGrade(grade,null).adjustment,'unavailable');
 assert.throws(()=>measureSourceTone(new Uint8Array(4)));
});
