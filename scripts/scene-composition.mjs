// Storyboard-aware composition. No face detector or inferred subject coordinates.
const profiles=Object.freeze({
 establishing:{zoom:1.045,speed:.55,pan:.08,minRetained:.90},
 full:{zoom:1.055,speed:.65,pan:.09,minRetained:.90},
 medium:{zoom:1.10,speed:.85,pan:.12,minRetained:.82},
 close:{zoom:1.055,speed:.60,pan:.07,minRetained:.92},
 detail:{zoom:1.035,speed:.45,pan:.05,minRetained:.95},
 action:{zoom:1.12,speed:1,pan:.16,minRetained:.80}
});
export function shotSize(scene){
 const hint=String(scene?.shot_size||'').toLowerCase().trim();
 if(Object.hasOwn(profiles,hint))return hint;
 const text=String(scene?.visual_prompt||'').toLowerCase().slice(0,2500);
 if(/\b(extreme close.up|macro|detail shot)\b/.test(text))return 'detail';
 if(/\b(close.up|headshot|portrait of|face fills)\b/.test(text))return 'close';
 if(/\b(establishing shot|wide shot|panorama|aerial|bird.s.eye)\b/.test(text))return 'establishing';
 if(/\b(full.body|full shot|long shot|head to toe)\b/.test(text))return 'full';
 if(/\b(chase|running|tracking|sprint|battle)\b/.test(text))return 'action';
 return 'medium';
}
export function planComposition(scene,{sourceWidth,sourceHeight,width,height}){
 if(![sourceWidth,sourceHeight,width,height].every(n=>Number.isInteger(n)&&n>0&&n<=16384)||![480,720,1080].includes(width)||height!==({480:854,720:1280,1080:1920})[width])throw Error('Invalid composition dimensions');
 const size=shotSize(scene),p=profiles[size];
 const ratio=(sourceWidth/sourceHeight)/(width/height);
 const retained=Math.min(ratio,1/ratio);
 const focus=scene?.focal_point;
 const valid=focus&&typeof focus.x==='number'&&typeof focus.y==='number'&&Number.isFinite(focus.x)&&Number.isFinite(focus.y)&&focus.x>=0&&focus.x<=1&&focus.y>=0&&focus.y<=1;
 const edgeFocus=Boolean(valid&&[focus.x,focus.y].some(v=>v<.15||v>.85));
 // Account for both the initial aspect crop and the maximum animated zoom.
 // This is a geometric framing budget, not subject or face detection.
 const edgeGuard=edgeFocus&&retained<.98;
 const cropBudgetExceeded=retained/1.035<p.minRetained;
 const fit=edgeGuard||cropBudgetExceeded?'contain':'cover';
 const maxZoom=fit==='contain'?1.045:Math.min(p.zoom,retained/p.minRetained);
 const clamp=n=>Math.max(.35,Math.min(.65,n));
 return {shot_size:size,fit,source_retained:Math.round(retained*1000)/1000,anchorX:valid?clamp(focus.x):.5,anchorY:valid?clamp(focus.y):.5,anchor_source:valid?'storyboard':'center',maxZoom,motionScale:p.speed,panScale:p.pan,framing_policy:'shot-aware-crop-budget-v3',fit_reason:edgeGuard?'edge_focal_point':cropBudgetExceeded?'crop_budget':'cover_within_budget',minimum_axis_retained:p.minRetained,worst_axis_retained:fit==='contain'?1:Math.round(retained/maxZoom*1000)/1000};
}
export function compositionFilter(width,height,composition,{motionSafe=false}={}){
 if(![480,720,1080].includes(width)||height!==({480:854,720:1280,1080:1920})[width]||!composition||!['cover','contain'].includes(composition.fit)||![composition.anchorX,composition.anchorY].every(n=>Number.isFinite(n)&&n>=.35&&n<=.65))throw Error('Invalid framing parameters');
 if(composition.fit==='contain'){
  // Single-input split graph: blurred color-matched margins instead of cropping faces.
  // A centered 92% inset leaves room for a bounded fractional camera transform.
  const fw=motionSafe?Math.floor(width*.92/2)*2:width,fh=motionSafe?Math.floor(height*.92/2)*2:height;
  return 'split=2[framebg][framefg];[framebg]scale='+width+':'+height+':force_original_aspect_ratio=increase:flags=bicubic,crop='+width+':'+height+',boxblur=12:2,eq=brightness=-0.045[frameback];[framefg]scale='+fw+':'+fh+':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos[framesubject];[frameback][framesubject]overlay=(W-w)/2:(H-h)/2:format=yuv444,setsar=1';
 }
 return 'scale='+width+':'+height+':force_original_aspect_ratio=increase:flags=lanczos,crop='+width+':'+height+':x=(in_w-out_w)*'+composition.anchorX+':y=(in_h-out_h)*'+composition.anchorY+',setsar=1';
}
