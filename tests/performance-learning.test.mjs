import test from 'node:test';
import assert from 'node:assert/strict';
import { performanceFeedback, youtubeDurationSeconds, durationLearning, inspectAudienceRetention } from '../src/index.js';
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
