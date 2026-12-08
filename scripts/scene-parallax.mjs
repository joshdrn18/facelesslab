import {execFileSync} from 'node:child_process';

// Only independently authored, transparent foreground layers are supported.
// A flattened scene is not a clean background and must never be used to fake depth.
export function parallaxGraph({width,height,fps,frames,mode='cinematic',direction='track-left'}){
  if(![480,720,1080].includes(width)||height!==({480:854,720:1280,1080:1920})[width]||![24,30].includes(fps)||!Number.isSafeInteger(frames)||frames<1||frames>181*fps)throw Error('Invalid parallax geometry');
  const strength={off:0,gentle:.65,cinematic:1,dynamic:1.25}[mode];
  if(strength===undefined||!['track-left','track-right','hold'].includes(direction))throw Error('Invalid parallax motion');
  const amount=direction==='hold'?0:strength*Math.min(1,frames/(fps*3));
  const sign=direction==='track-right'?-1:1;
  const sw=width*2,sh=height*2;
  const bw=Math.ceil(sw*1.08/2)*2,bh=Math.ceil(sh*1.08/2)*2;
  const easing=n=>{const p='min(1,max(0,('+n+')/'+Math.max(1,frames-1)+'))';return '('+p+'*'+p+'*'+p+'*(10-15*'+p+'+6*'+p+'*'+p+'))';};
  const back=easing('n'),front=easing('n-1');
  const dx=(sign*sw*.006*amount).toFixed(6),dy=(sh*.0015*amount).toFixed(6);
  const fx=(sign*sw*.034*amount).toFixed(6),fy=(sh*.004*amount).toFixed(6);
  // Full-resolution authored alpha is preserved. Oversampling limits integer
  // overlay/crop stepping to a half output pixel before Lanczos resampling.
  const graph="[0:v]scale="+bw+":"+bh+":force_original_aspect_ratio=increase:flags=lanczos,crop="+bw+":"+bh+",format=yuv444p,crop="+sw+":"+sh+":x='(in_w-out_w)/2-("+dx+")*("+back+"-0.5)':y='(in_h-out_h)/2-("+dy+")*("+back+"-0.5)':exact=1,setsar=1[bg];"+
    "[1:v]scale="+sw+":"+sh+":flags=lanczos,format=yuva444p,setsar=1[fg];"+
    "[bg][fg]overlay=x='("+fx+")*("+front+"-0.5)':y='("+fy+")*("+front+"-0.5)':eval=frame:format=yuv444:shortest=1,scale="+width+":"+height+":flags=lanczos,setsar=1";
  return graph;
}

export function validateForeground(path,width,height){
  const meta=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=width,height,pix_fmt,codec_name','-of','json',path],{encoding:'utf8',timeout:30000}));
  const v=meta.streams?.[0];
  if(!v||v.codec_name!=='png'||!['rgba','rgba64be','ya8','ya16be','pal8'].includes(v.pix_fmt)||v.width<128||v.height<128||v.width>4096||v.height>4096||Math.abs(v.width/v.height-width/height)>.003)throw Error('Parallax requires a portrait PNG foreground with alpha');
  const alpha=execFileSync('ffmpeg',['-v','error','-i',path,'-vf','format=rgba,alphaextract,scale=64:64:flags=area,format=gray','-frames:v','1','-threads','1','-f','rawvideo','-pix_fmt','gray','pipe:1'],{timeout:30000,maxBuffer:8192});
  if(alpha.length!==4096)throw Error('Invalid foreground alpha plane');
  let visible=0,transparent=0,edge=0;
  for(let y=0;y<64;y++)for(let x=0;x<64;x++){
    const a=alpha[y*64+x];
    if(a>=64)visible++;
    if(a<=16)transparent++;
    if((x<2||x>=62||y<2||y>=62)&&a>16)edge++;
  }
  if(visible<41||transparent<205||edge>0)throw Error('Foreground requires a visible cutout and transparent safety margins');
  return {visible_fraction:visible/4096,transparent_fraction:transparent/4096,safe_edges:true};
}
