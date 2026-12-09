import test from 'node:test';
import assert from 'node:assert/strict';
import { performanceFeedback, youtubeDurationSeconds, durationLearning, inspectAudienceRetention, publishingTimeLearning, previewControlledExperiment, evaluateControlledExperiment } from '../src/index.js';
const video=(id,percentage,engaged=200)=>({video_id:id,title:'Original '+id,engaged_views:engaged,average_view_percentage:percentage,average_view_duration:30,watch_minutes:100});
test('insufficient and missing metrics never produce a recommendation',()=>{
 assert.equal(performanceFeedback([video('a',80),video('b',90),video('c',null)]).available,false);
 assert.equal(performanceFeedback([video('a',80),video('b',90),video('c',20,99)]).experiments.length,0);
});
test('average view percentage above 100 is not clipped; comparison remains descriptive',()=>{
 const r=performanceFeedback([video('a',120),video('b',80),video('c',40)]);
 assert.equal(r.available,true);
 assert.equal(r.median_average_view_percentage,80);
 assert.equal(r.videos[0].average_view_percentage,120);
 assert.equal(r.experiments.length,1);
 assert.match(r.experiments[0].decision,/manually/);
 assert.match(r.limitations,/not causal attribution/);
});
test('small difference does not generate a winner or strategy change',()=>{
 const r=performanceFeedback([video('a',80),video('b',83),video('c',86)]);
 assert.equal(r.available,true);
 assert.equal(r.experiments.length,0);
});

test('duplicate video observations cannot inflate the learning cohort',()=>{
 const r=performanceFeedback([video('a',100),video('a',95),video('b',80),video('c',70)]);
 assert.equal(r.available,false);
 assert.equal(r.eligible_videos,2);
 assert.equal(performanceFeedback([video('',80),video('b',80),video('c',80)]).available,false);
});

test('provider duration parsing rejects missing, zero and malformed metadata',()=>{
 assert.equal(youtubeDurationSeconds('PT36S'),36);
 assert.equal(youtubeDurationSeconds('PT1M'),60);
 assert.equal(youtubeDurationSeconds('PT1M5.5S'),65.5);
 for(const x of [null,'PT','P1D','PT0S','PT-5S','36','PT1MNaNS'])assert.equal(youtubeDurationSeconds(x),null);
});
test('duration learning compares eligible bands without picking a winner',()=>{
 const rows=[...Array.from({length:3},(_,i)=>({...video('a'+i,90+i),duration_seconds:25})),...Array.from({length:3},(_,i)=>({...video('b'+i,70+i),duration_seconds:45,average_view_duration:35}))];
 const r=durationLearning(rows);
 assert.equal(r.available,true);
 assert.equal(r.eligible_videos,6);
 assert.equal(r.groups[0].median_view_percentage,91);
 assert.equal(r.groups[2].median_watch_seconds,35);
 assert.equal(r.review_only,true);
 assert.equal(r.proposal.minimum_videos_per_variant,3);
 assert.match(r.limitations,/not verified Shorts-only/);
 assert.equal(performanceFeedback(rows).duration_learning.available,true);
});
test('missing actual duration, insufficient samples, duplicate IDs and low engagement cannot produce duration advice',()=>{
 const rows=[{...video('a',100),duration_seconds:25},{...video('b',90),duration_seconds:25},{...video('c',85,99),duration_seconds:25},{...video('d',90),duration_seconds:45},{...video('e',90),duration_seconds:45},video('f',100),{...video('d',90),duration_seconds:45}];
 const r=durationLearning(rows);
 assert.equal(r.available,false);
 assert.equal(r.eligible_videos,3);
 assert.equal(r.groups[0].median_view_percentage,null);
 assert.equal(r.proposal,null);
});

const retentionVideo={video_id:'test-video',duration_seconds:40,engaged_views:200};
const curve=()=>Array.from({length:100},(_,i)=>({elapsedVideoTimeRatio:(i+1)/100,audienceWatchRatio:i<9?1.2:i<49?.8:.6}));
test('actual retention curve reports opening and aggregate drops without clipping replays',()=>{
 const r=inspectAudienceRetention(curve(),retentionVideo);
 assert.equal(r.available,true);
 assert.equal(r.curve.length,100);
 assert.equal(r.opening.first_watch_ratio,1.2);
 assert.equal(r.opening.near_three_seconds,3.2);
 assert.equal(r.review_only,true);
 assert.equal(r.largest_decreases[0].watch_ratio_change_pp,-40);
 assert.match(r.limitations,/not individual viewer exits/);
});
test('retention rejects missing segments, duplicates, malformed metrics and insufficient samples',()=>{
 const rows=curve();
 assert.equal(inspectAudienceRetention(rows.slice(1),retentionVideo).available,false);
 assert.equal(inspectAudienceRetention([...rows.slice(1),rows[1]],retentionVideo).available,false);
 assert.equal(inspectAudienceRetention([{...rows[0],audienceWatchRatio:null},...rows.slice(1)],retentionVideo).available,false);
 assert.equal(inspectAudienceRetention(rows,{...retentionVideo,engaged_views:99}).available,false);
 assert.equal(inspectAudienceRetention(rows,{...retentionVideo,duration_seconds:null}).available,false);
 assert.equal(inspectAudienceRetention([{...rows[0],elapsedVideoTimeRatio:0},...rows.slice(1)],retentionVideo).available,false);
});

const slotVideo=(id,published_at,percentage,duration_seconds=40)=>({...video(id,percentage),published_at,duration_seconds});
const slotRows=()=>[
 slotVideo('n1','2026-11-01T05:00:00Z',80),slotVideo('e1','2026-11-01T13:00:00Z',90),
 slotVideo('n2','2026-11-02T05:00:00Z',81),slotVideo('e2','2026-11-02T13:00:00Z',89),
 slotVideo('n3','2026-11-03T05:00:00Z',82),slotVideo('e3','2026-11-03T13:00:00Z',88)
];
test('publishing slot comparison uses actual WIB timestamps and distinct comparable pairs',()=>{
 const r=publishingTimeLearning(slotRows(),'2026-11-10','2026-12-07');
 assert.equal(r.available,true);
 assert.equal(r.matched_pairs,3);
 assert.equal(r.median_evening_minus_noon_retention_pp,8);
 assert.equal(r.review_only,true);
 assert.match(r.limitations,/not a randomized timing experiment/);
 assert.equal(new Set(r.pairs.map(p=>p.noon_video_id)).size,3);
 assert.equal(new Set(r.pairs.map(p=>p.evening_video_id)).size,3);
});
test('slot learning rejects insufficient or mismatched observations',()=>{
 const rows=slotRows();
 assert.equal(publishingTimeLearning(rows,'2026-11-11','2026-12-07').available,false);
 assert.equal(publishingTimeLearning(rows.slice(1),'2026-11-10','2026-12-07').available,false);
 assert.equal(publishingTimeLearning([...rows,rows[0]],'2026-11-10','2026-12-07').available,false);
 assert.equal(publishingTimeLearning(rows.map(r=>({...r,published_at:'2026-12-01T05:00:00Z'})),'2026-11-10','2026-12-07').available,false);
 assert.equal(publishingTimeLearning(rows.map((r,i)=>({...r,duration_seconds:i%2?55:25})),'2026-11-10','2026-12-07').available,false);
});
test('experiment preview balances variants and slots and cannot reserve or publish',()=>{
 for(const factor of ['hook','duration','slot']){
  const p=previewControlledExperiment(factor);
  assert.equal(p.review_only,true);
  assert.equal(p.reserved,false);
  assert.equal(p.randomized,false);
  assert.equal(p.automatic_winner,false);
  assert.equal(p.assignments.filter(a=>a.variant==='A').length,p.assignments.filter(a=>a.variant==='B').length);
  assert.equal(new Set(p.assignments.map(a=>a.day+':'+a.slot)).size,p.assignments.length);
  assert.ok(p.assignments.filter(a=>a.variant==='A').length>=3);
  if(factor!=='slot')for(const slot of ['12','20'])assert.equal(p.assignments.filter(a=>a.variant==='A'&&a.slot===slot).length,3);
 }
 assert.equal(previewControlledExperiment('everything'),null);
});

test('retention beats use observed milestones, preserve replays, and identify sustained declines',()=>{
 const rows=Array.from({length:100},(_,i)=>({elapsedVideoTimeRatio:(i+1)/100,audienceWatchRatio:1.2-i*.012}));
 const r=inspectAudienceRetention(rows,retentionVideo);
 const b=r.beat_intelligence;
 assert.equal(b.profile,'retention-beat-intelligence-v3');
 assert.equal(b.milestones[0].elapsed_seconds,3.2);
 assert.equal(b.milestones[1].elapsed_seconds,10);
 assert.equal(b.milestones[3].elapsed_seconds,20);
 assert.equal(b.milestones[5].elapsed_seconds,40);
 assert.ok(b.milestones[0].watch_ratio>1);
 assert.ok(b.sustained_decreases.length>0&&b.sustained_decreases.length<=3);
 assert.equal(b.review_focus,'sustained_decline');
 assert.equal(b.automatic_changes,false);
 for(const v of b.sustained_decreases)assert.ok(v.watch_ratio_change_pp<=-15);
 for(let i=0;i<b.sustained_decreases.length;i++)for(let j=i+1;j<b.sustained_decreases.length;j++){const a=b.sustained_decreases[i],c=b.sustained_decreases[j];assert.ok(a.to_seconds<=c.from_seconds||c.to_seconds<=a.from_seconds);}
});
test('a temporary drop and recovery is not classified as a sustained decline',()=>{
 const rows=Array.from({length:100},(_,i)=>({elapsedVideoTimeRatio:(i+1)/100,audienceWatchRatio:i===24?.5:1}));
 const b=inspectAudienceRetention(rows,retentionVideo).beat_intelligence;
 assert.equal(b.sustained_decreases.length,0);
 assert.equal(b.review_focus,'no_threshold_crossed');
 assert.equal(inspectAudienceRetention(rows.slice(1),retentionVideo).beat_intelligence,undefined);
});
test('opening decline is a review signal, not a causal hook verdict',()=>{
 const rows=Array.from({length:100},(_,i)=>({elapsedVideoTimeRatio:(i+1)/100,audienceWatchRatio:i<3?1.1:.8}));
 const b=inspectAudienceRetention(rows,retentionVideo).beat_intelligence;
 assert.equal(b.review_focus,'opening');
 assert.equal(b.review_only,true);
 assert.match(b.limitations,/not validated causal effects/);
});

test('hook performance separates opening from followthrough without inferring hook style',()=>{
 const analyze=fn=>inspectAudienceRetention(Array.from({length:100},(_,i)=>({elapsedVideoTimeRatio:(i+1)/100,audienceWatchRatio:fn(i)})),retentionVideo).hook_performance;
 const first=analyze(i=>i<3?1.2:1);
 assert.equal(first.review_focus,'opening');assert.equal(first.opening_change_pp,-20);
 assert.equal(first.opening_sample_seconds,3.2);assert.equal(first.followthrough_sample_seconds,10);
 assert.equal(first.hook_style_verified,false);assert.equal(first.automatic_winner,false);
 assert.equal(first.experiment_preview.factor,'hook');assert.equal(first.experiment_preview.reserved,false);
 const next=analyze(i=>i<12?1.1:.8);
 assert.equal(next.review_focus,'followthrough');assert.equal(next.followthrough_change_pp,-30);
 const both=analyze(i=>i<3?1.2:i<12?1:.8);
 assert.equal(both.review_focus,'opening_and_followthrough');
 const recovery=analyze(i=>i<3?1.2:i<12?.9:1.1);
 assert.equal(recovery.recovery_after_opening,true);
 const flat=analyze(()=>1.3);
 assert.equal(flat.review_focus,'no_threshold_crossed');assert.equal(flat.experiment_preview,null);
 assert.equal(inspectAudienceRetention(curve().slice(1),retentionVideo).hook_performance,undefined);
});

test('duration intelligence distinguishes retention/watch-time tradeoffs and variability',()=>{
 const rows=[...Array.from({length:3},(_,i)=>({...video('short'+i,95+i*5),duration_seconds:25,average_view_duration:23+i})),...Array.from({length:3},(_,i)=>({...video('long'+i,70+i*5),duration_seconds:50,average_view_duration:34+i}))];
 const r=durationLearning(rows).duration_intelligence;
 assert.equal(r.available,true);assert.equal(r.automatic_winner,false);
 assert.deepEqual(r.comparisons,[{shorter_band:'15–29s',longer_band:'45–60s',longer_minus_shorter_retention_pp:-25,longer_minus_shorter_watch_seconds:11,pattern:'tradeoff'}]);
 assert.equal(r.variability[0].retention_mad_pp,5);
 assert.equal(r.variability[0].watch_mad_seconds,1);
 assert.equal(r.variability[1].retention_mad_pp,null);
 assert.match(r.limitations,/not statistical significance/);
 const missing=durationLearning(rows.slice(0,4)).duration_intelligence;
 assert.equal(missing.available,false);assert.deepEqual(missing.comparisons,[]);
 assert.equal(durationLearning([...rows,rows[0]]).duration_intelligence.available,false);
});
test('duration intelligence does not declare a winner when both metrics move together',()=>{
 const rows=[...Array.from({length:3},(_,i)=>({...video('a'+i,70),duration_seconds:25,average_view_duration:20})),...Array.from({length:3},(_,i)=>({...video('b'+i,90),duration_seconds:50,average_view_duration:40}))];
 const r=durationLearning(rows).duration_intelligence;
 assert.equal(r.comparisons[0].pattern,'same_direction');assert.equal(r.review_only,true);assert.equal(r.automatic_winner,false);
});

test('slot matching recovers feasible pairs stranded by the nearest greedy seed',()=>{
 const rows=[
  slotVideo('n1','2026-11-01T05:00:00Z',80),
  slotVideo('n2','2026-11-08T05:00:00Z',81),
  slotVideo('e1','2026-11-01T13:00:00Z',90),
  slotVideo('e2','2026-10-25T13:00:00Z',70),
  slotVideo('n3','2026-11-20T05:00:00Z',82),
  slotVideo('e3','2026-11-20T13:00:00Z',84)
 ];
 const r=publishingTimeLearning(rows,'2026-11-25','2026-12-22');
 assert.equal(r.available,true);assert.equal(r.matched_pairs,3);
 assert.ok(r.pairs.some(p=>p.noon_video_id==='n1'&&p.evening_video_id==='e2'));
 assert.ok(r.pairs.some(p=>p.noon_video_id==='n2'&&p.evening_video_id==='e1'));
 assert.equal(new Set(r.pairs.map(p=>p.evening_video_id)).size,3);
 assert.deepEqual(r.slot_intelligence.retention_distribution,{evening_higher:1,noon_higher:1,within_review_band:1});
 assert.deepEqual(r.slot_intelligence.watch_distribution,{evening_higher:0,noon_higher:0,within_review_band:3});
 assert.equal(r.slot_intelligence.unmatched_noon,0);
 assert.equal(r.slot_intelligence.automatic_schedule_change,false);
 assert.deepEqual(publishingTimeLearning([...rows].reverse(),'2026-11-25','2026-12-22').pairs,r.pairs);
});
test('slot intelligence with insufficient matched samples suppresses distributions',()=>{
 const r=publishingTimeLearning(slotRows().slice(0,4),'2026-11-10','2026-12-07').slot_intelligence;
 assert.equal(r.available,false);assert.equal(r.retention_distribution,null);assert.equal(r.watch_distribution,null);
 assert.equal(r.automatic_schedule_change,false);
});

const evalNow=Date.parse('2026-12-09T12:00:00Z');
function experimentRows(factor){
 const base=Date.parse('2026-11-01T00:00:00Z'),day=86400000;
 const date=t=>new Date(t).toISOString().slice(0,10);
 return previewControlledExperiment(factor).assignments.map((a,i)=>{
  const d=base+(a.day-1)*day;
  return {...a,video_id:'video'+String(i).padStart(6,'0'),published_at:new Date(d+(Number(a.slot)-7)*3600000).toISOString(),publication_reporting_date:date(d),start_date:date(d+day),end_date:date(d+7*day),engaged_views:150,average_view_percentage:a.variant==='A'?80:90,average_view_duration:a.variant==='A'?32:28};
 });
}
test('controlled experiment evaluation requires a complete matched draft and exposes tradeoffs',()=>{
 for(const factor of ['hook','duration','slot']){
  const observations=experimentRows(factor),input={factor,anchor_date:'2026-11-01',observations};
  const r=evaluateControlledExperiment(input,evalNow);
  assert.equal(r.available,true);assert.equal(r.source,'manual_observations_unverified');
  assert.equal(r.groups.A.videos,r.groups.B.videos);
  assert.equal(r.b_minus_a_retention_pp,10);assert.equal(r.b_minus_a_watch_seconds,-4);
  assert.equal(r.pattern,'tradeoff');assert.equal(r.automatic_winner,false);assert.equal(r.automatic_changes,false);
  assert.equal(evaluateControlledExperiment({...input,observations:observations.slice(1)},evalNow).available,false);
  for(const patch of [{video_id:observations[1].video_id},{variant:'invalid'},{engaged_views:99},{start_date:'2026-11-01'},{published_at:'2026-11-01T00:00:00Z'},{average_view_percentage:null}]){
   assert.equal(evaluateControlledExperiment({...input,observations:[{...observations[0],...patch},...observations.slice(1)]},evalNow).available,false);
  }
  assert.equal(evaluateControlledExperiment(input,Date.parse('2026-11-07T12:00:00Z')).available,false);
 }
});
