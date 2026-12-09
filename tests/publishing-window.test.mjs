import test from 'node:test';
import assert from 'node:assert/strict';
import { publishingWindow,scheduledWindow } from '../scripts/publishing-window.mjs';
const time=s=>Date.parse('2026-12-09T'+s+'Z');
test('primary and recovery schedules map to identical WIB publishing slots',()=>{
 const first=scheduledWindow({schedule:'43 3 * * *',now:time('03:43:00')});
 assert.equal(first.target,'2026-12-09T05:00:00.000Z');
 assert.equal(first.remainingMs,77*60000);
 assert.equal(first.eligible,true);
 const recovery=scheduledWindow({schedule:'17 4 * * *',now:time('04:17:00'),recoveryEnabled:true});
 assert.equal(recovery.target,first.target);
 assert.equal(recovery.remainingMs,43*60000);
 assert.equal(recovery.eligible,true);
 assert.equal(scheduledWindow({schedule:'17 4 * * *',now:time('04:17:00')}).reason,'recovery_disabled');
 assert.equal(scheduledWindow({schedule:'17 12 * * *',now:time('12:17:00'),recoveryEnabled:true}).target,'2026-12-09T13:00:00.000Z');
});
test('late, early, paused and invalid schedules never authorize upload',()=>{
 for(const t of ['01:00:00','04:41:00','05:01:00','14:52:38','22:38:52'])assert.equal(scheduledWindow({schedule:'43 3 * * *',now:time(t)}).eligible,false);
 assert.equal(scheduledWindow({schedule:'43 3 * * *',now:time('03:43:00'),paused:true}).reason,'paused');
 assert.throws(()=>scheduledWindow({schedule:'invalid',now:time('03:43:00')}));
 assert.throws(()=>publishingWindow({slot:'13'}));
});
test('runner retains final two-minute minimum and exact upper-bound guard',()=>{
 assert.equal(publishingWindow({slot:'12',now:time('03:30:00'),minimumMinutes:2}).eligible,true);
 assert.equal(publishingWindow({slot:'12',now:time('03:29:59'),minimumMinutes:2}).eligible,false);
 assert.equal(publishingWindow({slot:'12',now:time('04:58:00'),minimumMinutes:2}).eligible,true);
 assert.equal(publishingWindow({slot:'12',now:time('04:58:01'),minimumMinutes:2}).eligible,false);
});
