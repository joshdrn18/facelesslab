// Shared WIB publishing-window policy. Pure, deterministic, no network or writes.
export const PRIMARY_SCHEDULES=Object.freeze({'43 3 * * *':'12','43 11 * * *':'20'});
export const RECOVERY_SCHEDULES=Object.freeze({'17 4 * * *':'12','17 12 * * *':'20'});
export function publishingWindow({slot,now=Date.now(),minimumMinutes=20}={}){
 if(!['12','20'].includes(slot)||!Number.isFinite(now)||!Number.isFinite(minimumMinutes)||minimumMinutes<2||minimumMinutes>90)throw Error('Invalid publishing window');
 const wibDay=new Date(now+7*3600000).toISOString().slice(0,10);
 const target=Date.parse(wibDay+'T'+slot+':00:00+07:00');
 const remainingMs=target-now;
 const eligible=remainingMs>=minimumMinutes*60000&&remainingMs<=90*60000;
 return {slot,target:new Date(target).toISOString(),remainingMs,eligible,reason:eligible?'eligible':remainingMs<minimumMinutes*60000?'insufficient_runway':'outside_authorized_window'};
}
export function scheduledWindow({schedule,now=Date.now(),paused=false,recoveryEnabled=false}={}){
 const primary=Object.hasOwn(PRIMARY_SCHEDULES,schedule),recovery=Object.hasOwn(RECOVERY_SCHEDULES,schedule);
 if(!primary&&!recovery)throw Error('Unrecognized publishing schedule');
 const slot=(primary?PRIMARY_SCHEDULES:RECOVERY_SCHEDULES)[schedule];
 const window=publishingWindow({slot,now});
 if(paused)return {...window,eligible:false,reason:'paused'};
 if(recovery&&!recoveryEnabled)return {...window,eligible:false,reason:'recovery_disabled'};
 return {...window,trigger:primary?'primary':'recovery'};
}
