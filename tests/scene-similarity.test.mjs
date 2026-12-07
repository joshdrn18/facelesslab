import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageDescriptor,compareDescriptors,inspectSceneSimilarity } from '../scripts/scene-similarity.mjs';
const pattern=()=>Uint8Array.from({length:3072},(_,i)=>(Math.floor(i/3)%32<16?45:205));
test('small color changes preserve similarity but unrelated composition does not',()=>{
 const a=pattern(),b=a.map(x=>x+4),c=Uint8Array.from({length:3072},(_,i)=>Math.floor(i/96)<16?45:205);
 assert.equal(compareDescriptors(imageDescriptor(a),imageDescriptor(b)).nearDuplicate,true);
 assert.equal(compareDescriptors(imageDescriptor(a),imageDescriptor(c)).nearDuplicate,false);
 assert.equal(compareDescriptors(imageDescriptor(new Uint8Array(3072)),imageDescriptor(new Uint8Array(3072))).nearDuplicate,false);
});
test('FFmpeg similarity scan decodes re-encoded source images', {timeout:60000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fl-similarity-'));
 try{
  const a=join(dir,'a.png'),b=join(dir,'b.jpg');
  execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','testsrc2=s=320x480','-frames:v','1','-threads','1',a]);
  execFileSync('ffmpeg',['-v','error','-y','-i',a,'-frames:v','1','-threads','1','-q:v','2',b]);
  const result=inspectSceneSimilarity([a,b]);
  assert.ok(result.warnings.some(w=>w.type==='NEAR_DUPLICATE_COMPOSITION'),JSON.stringify(result));
 }finally{await rm(dir,{recursive:true,force:true});}
});
