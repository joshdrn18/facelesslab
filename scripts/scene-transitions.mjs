// Frame-preserving editorial transitions. Never accept raw FFmpeg from storyboards.
export function planTransitions(scenes,frames,fps){
 if(!Array.isArray(scenes)||!Array.isArray(frames)||!scenes.length||scenes.length!==frames.length||scenes.length>20||![24,30].includes(fps)||frames.some(n=>!Number.isInteger(n)||n<1))throw Error('Invalid transition timeline');
 return scenes.slice(0,-1).map((scene,i)=>{
  const hint=String(scene?.transition||'').trim().toLowerCase();
  const next=String(scenes[i+1]?.visual_prompt||'').slice(0,2500).toLowerCase();
  const current=String(scene?.visual_prompt||'').slice(0,2500).toLowerCase();
  const contextual=hint==='auto'||hint==='';
  const urgent=/\b(chase|sprint|explosion|battle|pursuit|impact)\b/.test(current+' '+next);
  let kind='cut',direction=null;
  const directional=hint.match(/^(?:reveal|soft reveal|soft wipe) (left|right|up|down)$/);
  if(/^(dip|dip to black|fade to black|fade out|fade)$/.test(hint))kind='dip';
  else if(/^(dissolve|cross dissolve|crossfade|cross fade)$/.test(hint))kind='dissolve';
  else if(directional){kind='reveal';direction=directional[1];}
  else if(/^(reveal|soft reveal|soft wipe)$/.test(hint))kind='reveal';
  else if(contextual&&!urgent&&/\b(dream sequence|memory sequence|flashback)\b/.test(next))kind='dissolve';
  else if(contextual&&!urgent&&/\b(portal reveal|dramatic reveal|new world reveal)\b/.test(next))kind='reveal';
  const count=Math.min(Math.round(fps*(kind==='dip'?.16:kind==='reveal'?.28:.24)),Math.floor((frames[i]-1)/4),Math.floor((frames[i+1]-1)/4));
  if(count<3||kind==='cut')return {boundary:i+1,kind:'cut',frames:0};
  return {boundary:i+1,kind,frames:count,...(direction?{direction}:{})};
 });
}
// Blend the outgoing shot's final frame into the incoming shot's actual frames.
// This deliberately avoids shortening either shot or shifting narration/captions.
export function transitionGraph({kind,frames,previousFrames,currentFrames,fps,direction='right'}){
 if(!['dissolve','reveal'].includes(kind)||![24,30].includes(fps)||![frames,previousFrames,currentFrames].every(Number.isSafeInteger)||frames<3||frames>Math.round(fps*.3)||previousFrames<frames||currentFrames<frames)throw Error('Invalid transition graph');
 const p='min(1,max(0,T*'+fps+'/'+(frames-1)+'))';
 if(!['left','right','up','down'].includes(direction))throw Error('Invalid transition direction');
 // Cache polynomial terms per pixel; blend ONLY the transition prefix.
 const ease='st(0,'+p+');st(1,ld(0)*ld(0)*ld(0)*(10-15*ld(0)+6*ld(0)*ld(0)));';
 const axis=['left','right'].includes(direction)?'W':'H';
 const coordinate={right:'X',left:'(W-1-X)',down:'Y',up:'(H-1-Y)'}[direction];
 const edge='st(2,min(1,max(0,(ld(1)*('+axis+'+'+axis+'*0.24)-'+coordinate+')/('+axis+'*0.24))));';
 const expr=ease+(kind==='reveal'?edge+'A+(B-A)*ld(2)*ld(2)*(3-2*ld(2))':'A+(B-A)*ld(1)');
 const hasTail=currentFrames>frames;
 const prefix='[0:v]trim=start_frame='+(previousFrames-1)+':end_frame='+previousFrames+',settb=1/'+fps+',setpts=0,tpad=stop_mode=clone:stop='+(frames-1)+',setpts=N,format=yuv444p[a];';
 const incoming=hasTail?'[1:v]split=2[head][tail];[head]':'[1:v]';
 const blend=incoming+'trim=end_frame='+frames+',settb=1/'+fps+',setpts=N,format=yuv444p[b];[a][b]blend=all_expr=\''+expr+'\':shortest=1,format=yuv420p,setsar=1';
 if(!hasTail)return prefix+blend+'[v]';
 // A separate passthrough tail avoids evaluating blend expressions across the
 // remaining scene. Normalize both timestamps before concat, then restore CFR.
 return prefix+blend+'[prefix];[tail]trim=start_frame='+frames+',settb=1/'+fps+',setpts=N,format=yuv420p,setsar=1[rest];[prefix][rest]concat=n=2:v=1:a=0,settb=1/'+fps+',setpts=N[v]';
}
