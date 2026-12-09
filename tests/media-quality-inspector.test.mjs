import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectScanLog,evaluateMediaQuality,inspectMedia,parseAudioLoudness,evaluateAudioLoudness,scoreMediaQuality } from '../scripts/media-quality-inspector.mjs';

const expected={width:480,height:854,fps:24};
const video={width:480,height:854,codec_name:'h264',pix_fmt:'yuv420p',avg_frame_rate:'24/1',duration:'10'};
const audio={codec_name:'aac',duration:'10'};
const format={size:'24000'};
const scan=log=>inspectScanLog(log,10);
const evaluate=(log,overrides={})=>evaluateMediaQuality({duration:10,video,audio,format,scan:scan(log),expected,...overrides});
test('scan intervals are clamped, merged and closed at EOF',()=>{
 const report=scan('black_start:-1 black_end:1.5\nblack_start:1 black_end:2\nsilence_start:8\nlavfi.freezedetect.freeze_start: 5\nlavfi.freezedetect.freeze_end: 9');
 assert.deepEqual(report.black,{count:1,seconds:2,longest:2,ratio:.2});
 assert.equal(report.silence.seconds,2);
 assert.equal(report.freeze.seconds,4);
});
test('short dip and static shot warn without blocking',()=>{
 const q=evaluate('black_start:1 black_end:1.8\nlavfi.freezedetect.freeze_start: 2\nlavfi.freezedetect.freeze_end: 7');
 assert.equal(q.passed,true);
 assert.ok(q.warnings.includes('BLACK_SEGMENTS'));
 assert.ok(q.warnings.includes('STATIC_OR_FROZEN_SEGMENTS'));
});
test('long black or silent sections block the video',()=>{
 const q=evaluate('black_start:0 black_end:4\nsilence_start:3\nsilence_end:8');
 assert.equal(q.passed,false);
 assert.ok(q.errors.includes('EXCESSIVE_BLACK_FRAMES'));
 assert.ok(q.errors.includes('EXCESSIVE_AUDIO_SILENCE'));
});
test('unexpected frame rate or audio drift blocks the video',()=>{
 const q=evaluate('',{video:{...video,avg_frame_rate:'30/1'},audio:{...audio,duration:'8'}});
 assert.ok(q.errors.includes('FRAME_RATE_MISMATCH'));
 assert.ok(q.errors.includes('AUDIO_VIDEO_DURATION_MISMATCH'));
});
test('real FFmpeg detects black frames and missing narration', {timeout:120000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fl-media-qc-'));
 try{
  const create=(name,visual,sound)=>{
   const p=join(dir,name+'.mp4');
   execFileSync('ffmpeg',['-v','error','-nostdin','-y','-f','lavfi','-i',visual,'-f','lavfi','-i',sound,'-t','4','-c:v','libx264','-threads','2','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac',p],{timeout:30000});
   return p;
  };
  const moving='testsrc2=s=480x854:r=24',black='color=c=black:s=480x854:r=24';
  const tone='sine=frequency=440:sample_rate=48000',silent='anullsrc=r=48000:cl=mono';
  const good=inspectMedia(create('good',moving,tone),expected);
  assert.equal(good.passed,true,JSON.stringify(good));
  assert.equal(good.quality_score.complete,true);
  assert.ok(Number.isFinite(good.quality_score.score));
  assert.equal(good.metrics.temporal.scan_passes,1);
  assert.equal(good.metrics.temporal.cadence.frames,96);
  assert.equal(good.metrics.temporal.visual.frames,96);
  assert.ok(good.metrics.temporal.scan_elapsed_ms>=0);
  assert.ok(Number.isFinite(good.metrics.audio_loudness.integrated_lufs));
  assert.ok(Number.isFinite(good.metrics.audio_loudness.true_peak_dbfs));
  const dark=inspectMedia(create('black',black,tone),expected);
  assert.ok(dark.errors.includes('EXCESSIVE_BLACK_FRAMES'),JSON.stringify(dark));
  assert.equal(dark.quality_score.grade,'rejected');
  const faint=inspectMedia(create('faint',moving,tone+',volume=0.1'),expected);
  assert.ok(faint.errors.includes('NARRATION_TOO_QUIET'),JSON.stringify(faint));
  const quiet=inspectMedia(create('silent',moving,silent),expected);
  assert.ok(quiet.errors.includes('EXCESSIVE_AUDIO_SILENCE'),JSON.stringify(quiet));
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('final EBU R128 summary parses measured signal and rejects unavailable data',()=>{
 const log='Integrated loudness:\n I: -16.2 LUFS\n Threshold: -26.1 LUFS\n Loudness range:\n LRA: 3.2 LU\n True peak:\n Peak: -1.4 dBFS';
 assert.deepEqual(parseAudioLoudness(log),{integrated_lufs:-16.2,loudness_range_lu:3.2,true_peak_dbfs:-1.4});
 assert.deepEqual(evaluateAudioLoudness(parseAudioLoudness(log)),{errors:[],warnings:[]});
 assert.equal(parseAudioLoudness('incomplete'),null);
 assert.ok(evaluateAudioLoudness(null).errors.includes('AUDIO_LOUDNESS_UNAVAILABLE'));
});
test('loudness gate rejects severe level and peak errors but warns on mild deviation',()=>{
 const report=(integrated_lufs,true_peak_dbfs,loudness_range_lu=3)=>evaluateAudioLoudness({integrated_lufs,true_peak_dbfs,loudness_range_lu});
 assert.ok(report(-35,-20).errors.includes('NARRATION_TOO_QUIET'));
 assert.ok(report(-8,-1).errors.includes('NARRATION_TOO_LOUD'));
 assert.ok(report(-16,.8).errors.includes('AUDIO_TRUE_PEAK_EXCEEDED'));
 assert.deepEqual(report(-22,-.2,13).errors,[]);
 assert.deepEqual(report(-22,-.2,13).warnings,['NARRATION_BELOW_TARGET','AUDIO_PEAK_NEAR_CLIPPING','HIGH_AUDIO_DYNAMIC_RANGE']);
});

test('quality score is diagnostic only and refuses to invent missing measurements',()=>{
 const good={errors:[],warnings:[],scan:{black:{ratio:0},freeze:{ratio:0},silence:{ratio:0}},temporal:{cadence:{passed:true},visual:{motion_reversals:0,frames:100}},audioLoudness:{integrated_lufs:-16,true_peak_dbfs:-1.5}};
 assert.equal(scoreMediaQuality(good).score,100);
 assert.equal(scoreMediaQuality(good).motion_evidence.status,'unavailable');
 const tracked=(pairs)=>scoreMediaQuality({...good,temporal:{...good.temporal,visual:{...good.temporal.visual,reliable_motion_pairs:pairs}}}).motion_evidence;
 assert.deepEqual(tracked(0).status,'limited');
 assert.equal(tracked(0).coverage,0);
 assert.equal(tracked(50).status,'measured');
 assert.equal(tracked(50).coverage,.5051);
 assert.equal(scoreMediaQuality({...good,errors:['HARD_GATE']}).grade,'rejected');
 assert.equal(scoreMediaQuality({...good,audioLoudness:null}).score,null);
 assert.ok(scoreMediaQuality({...good,scan:{...good.scan,black:{ratio:.2}}}).score<100);
 assert.ok(scoreMediaQuality({...good,temporal:{...good.temporal,visual:{motion_reversals:20,frames:100}}}).score<100);
});

test('technical score exposes separate slow-motion evidence without changing the mandatory gate',()=>{
 const base={scan:{black:{ratio:0},freeze:{ratio:0},silence:{ratio:0}},temporal:{cadence:{passed:true},visual:{motion_reversals:0,frames:100,reliable_motion_pairs:0,multiscale_motion:{lag_frames:4,windows:20,reliable_pairs:10,reversals:1}}},audioLoudness:{integrated_lufs:-16,true_peak_dbfs:-1.5}};
 const score=scoreMediaQuality(base);
 assert.equal(score.motion_evidence.status,'limited');
 assert.equal(score.slow_motion_evidence.status,'measured');
 assert.equal(score.slow_motion_evidence.coverage,.5);
 assert.equal(score.gate_passed,true);
 assert.equal(scoreMediaQuality({...base,errors:['HARD_GATE']}).gate_passed,false);
});
