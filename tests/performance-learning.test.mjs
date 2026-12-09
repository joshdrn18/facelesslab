import test from 'node:test';
import assert from 'node:assert/strict';
import { performanceFeedback } from '../src/index.js';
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
