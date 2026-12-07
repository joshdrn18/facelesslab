import { execFileSync } from 'node:child_process';
// Local pixel analysis: no provider request or biometric identification.
export function imageDescriptor(rgb){
 if(!rgb||rgb.length!==32*32*3)throw Error('Invalid RGB thumbnail');
 const lum=new Float64Array(1024);
 let sum=0;
 for(let i=0;i<1024;i++){
  lum[i]=.2126*rgb[i*3]+.7152*rgb[i*3+1]+.0722*rgb[i*3+2];sum+=lum[i];
 }
 const mean=sum/1024;
 const contrast=Math.sqrt(lum.reduce((s,v)=>s+(v-mean)**2,0)/1024);
 const bits=[];
 for(let y=0;y<8;y++)for(let x=0;x<8;x++){
  let left=0,right=0;
  for(let j=0;j<4;j++)for(let k=0;k<2;k++){
   const offset=(y*4+j)*32+x*4+k;
   left+=lum[offset];right+=lum[offset+2];
  }
  bits.push(left>right?1:0);
 }
 return {rgb:Array.from(rgb),bits,mean,contrast};
}
export function compareDescriptors(a,b){
 if(a?.rgb?.length!==3072||b?.rgb?.length!==3072||a?.bits?.length!==64||b?.bits?.length!==64)throw Error('Invalid image descriptor');
 const hamming=a.bits.reduce((s,v,i)=>s+(v!==b.bits[i]?1:0),0);
 const pixelError=a.rgb.reduce((s,v,i)=>s+Math.abs(v-b.rgb[i]),0)/3072/255;
 const nearDuplicate=hamming<=5&&pixelError<=.035&&Math.min(a.contrast,b.contrast)>=10;
 return {hamming,pixelError:Number(pixelError.toFixed(4)),nearDuplicate,lowDetail:Math.min(a.contrast,b.contrast)<10};
}
export function describeImage(path){
 const bytes=execFileSync('ffmpeg',['-v','error','-nostdin','-threads','1','-i',path,'-frames:v','1','-filter_threads','1','-vf','scale=32:32:flags=area','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{timeout:15000,maxBuffer:65536});
 return imageDescriptor(bytes);
}
export function inspectSceneSimilarity(paths){
 const descriptors=paths.map(describeImage),warnings=[];
 for(let i=0;i<descriptors.length;i++){
  if(descriptors[i].contrast<10)warnings.push({type:'LOW_IMAGE_DETAIL',scene:i+1});
  for(let j=0;j<i;j++){
   const match=compareDescriptors(descriptors[j],descriptors[i]);
   if(match.nearDuplicate)warnings.push({type:'NEAR_DUPLICATE_COMPOSITION',scenes:[j+1,i+1],hamming:match.hamming,pixelError:match.pixelError});
  }
 }
 return {profile:'pixel-similarity-v1',warnings};
}
