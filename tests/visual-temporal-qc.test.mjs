import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectCadence,inspectVisualSamples} from '../scripts/visual-temporal-qc.mjs';
import {evaluateMediaQuality} from '../scripts/media-quality-inspector.mjs';
const fps=30,W=54,H=96;
function synthetic(shifts){
 const raw=new Uint8Array(W*H*shifts.length);
 const pattern=(x,y)=>{let n=Math.imul(x+123,73856093)^Math.imul(y+123,19349663);n^=n>>>13;n=Math.imul(n,1274126177);return 70+((n>>>0)%100);};
 shifts.forEach((shift,i)=>{for(let y=0;y<H;y++)for(let x=0;x<W;x++)raw[i*W*H+y*W+x]=pattern(x-shift,y);});
 return raw;
}
test('cadence catches missing, duplicate and irregular timestamps',()=>{
 const good=Array.from({length:60},(_,i)=>i/fps);
 assert.equal(inspectCadence(good,fps,2).passed,true);
 assert.equal(inspectCadence(good.filter((_,i)=>i!==20),fps,2).passed,false);
 const bad=[...good];bad[20]=bad[19];assert.equal(inspectCadence(bad,fps,2).passed,false);
 assert.throws(()=>inspectCadence([NaN,1],fps,2));
});
test('static images and monotonic motion are not classified as jitter',()=>{
 const fixed=inspectVisualSamples(synthetic(Array(20).fill(0)),{fps});
 const smooth=inspectVisualSamples(synthetic(Array.from({length:20},(_,i)=>i)),{fps});
 assert.equal(fixed.motion_reversals,0);
 assert.equal(smooth.motion_reversals,0);
 assert.ok(smooth.reliable_motion_pairs>=10);
 assert.ok(!smooth.warnings.includes('POSSIBLE_CAMERA_JITTER'));
});
test('repeated opposing motion is detected and sustained reversals block publishing',()=>{
 const visual=inspectVisualSamples(synthetic(Array.from({length:60},(_,i)=>i%2*2)),{fps});
 assert.ok(visual.motion_reversals>=8,JSON.stringify(visual));
 assert.ok(visual.longest_reversal_run>=6);
 assert.ok(visual.warnings.includes('POSSIBLE_CAMERA_JITTER'));
 const cadence=inspectCadence(Array.from({length:60},(_,i)=>i/fps),fps,2);
 const clean={count:0,seconds:0,longest:0,ratio:0};
 const report=evaluateMediaQuality({duration:2,video:{width:720,height:1280,codec_name:'h264',pix_fmt:'yuv420p',avg_frame_rate:'30/1',duration:2},audio:{codec_name:'aac',duration:2},format:{size:5000},scan:{black:clean,silence:clean,freeze:clean},expected:{width:720,height:1280,fps},temporal:{cadence,visual}});
 assert.ok(!report.passed);
 assert.ok(report.errors.includes('EXCESSIVE_MOTION_REVERSALS'));
});
test('exposure checks warn only on sustained near-dark or near-white content',()=>{
 const raw=new Uint8Array(W*H*90);raw.fill(15);
 const low=inspectVisualSamples(raw,{fps});
 assert.equal(low.dark_ratio,1);assert.ok(low.warnings.includes('SUSTAINED_LOW_EXPOSURE'));
 raw.fill(249);assert.ok(inspectVisualSamples(raw,{fps}).warnings.includes('SUSTAINED_HIGH_EXPOSURE'));
 raw.fill(90);assert.deepEqual(inspectVisualSamples(raw,{fps}).warnings,[]);
});

test('stop-and-go camera jitter is detected across short stationary holds',()=>{
 const shifts=Array.from({length:60},(_,i)=>Math.floor(i/2)%2*2);
 const visual=inspectVisualSamples(synthetic(shifts),{fps});
 assert.ok(visual.bridged_motion_reversals>=8,JSON.stringify(visual));
 assert.ok(visual.longest_reversal_run>=6);
 assert.ok(visual.warnings.includes('POSSIBLE_CAMERA_JITTER'));
});
test('monotonic movement with short pauses remains clean',()=>{
 const shifts=Array.from({length:60},(_,i)=>Math.floor(i/3));
 const visual=inspectVisualSamples(synthetic(shifts),{fps});
 assert.equal(visual.motion_reversals,0);
 assert.equal(visual.bridged_motion_reversals,0);
 assert.ok(!visual.warnings.includes('POSSIBLE_CAMERA_JITTER'));
});
test('long stationary holds reset the motion sequence',()=>{
 const shifts=Array.from({length:60},(_,i)=>Math.floor(i/6)%2*2);
 const visual=inspectVisualSamples(synthetic(shifts),{fps});
 assert.equal(visual.bridged_motion_reversals,0);
 assert.equal(visual.longest_reversal_run,0);
});

test('multiscale motion reports slow translation and separates stationary holds from uncertainty',()=>{
 const smooth=inspectVisualSamples(synthetic(Array.from({length:64},(_,i)=>Math.floor(i/4))),{fps});
 const m=smooth.multiscale_motion;
 assert.equal(m.windows,15);assert.equal(m.reliable_pairs,15);assert.equal(m.reversals,0);
 assert.equal(m.coverage,1);
 const fixed=inspectVisualSamples(synthetic(Array(64).fill(0)),{fps}).multiscale_motion;
 assert.equal(fixed.stationary_windows,15);assert.equal(fixed.reliable_pairs,0);
 const flat=inspectVisualSamples(new Uint8Array(W*H*64).fill(90),{fps}).multiscale_motion;
 assert.equal(flat.unknown_windows,15);assert.equal(flat.stationary_windows,0);
});
test('multiscale diagnostic exposes slow reversals without overriding existing hard gates',()=>{
 const m=inspectVisualSamples(synthetic(Array.from({length:64},(_,i)=>Math.floor(i/4)%2)),{fps}).multiscale_motion;
 assert.equal(m.reliable_pairs,15);assert.equal(m.reversals,14);
});
