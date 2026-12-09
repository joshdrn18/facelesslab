// Shared deterministic continuity check: metadata, not visual face recognition.
export const CONTINUITY_QC_PROFILE="continuity-metadata-v1";
const text=(v,n)=>typeof v==="string"?v.replace(/\s+/g," ").trim().slice(0,n):"";
const ids=xs=>Array.isArray(xs)?[...new Set(xs.filter(x=>typeof x==="string"))].sort():[];
const canonical=value=>JSON.stringify(value);
export function sceneContinuityManifest(script,scene,cast){
 const chars=Array.isArray(cast)?cast:[];
 const profiles=chars.map(c=>({
  id:c.id,name:text(c.name,80),visual_identity:text(c.visual_identity,600),
  signature_outfit:text(c.signature_outfit,350),distinctive_features:text(c.distinctive_features,350),
  signature_equipment:text(c.signature_equipment,350),
  equipment:{
   outfit:text(scene?.character_equipment?.[c.id]?.outfit,180)||text(c.signature_outfit,180),
   equipment:text(scene?.character_equipment?.[c.id]?.equipment,180)||text(c.signature_equipment,180),
   condition:text(scene?.character_equipment?.[c.id]?.condition,90)||"normal"
  },
  reference_sha256:text(c.character_reference_sha256,64),
  reference_key:text(c.character_reference_object_key,1024)
 })).sort((a,b)=>a.id.localeCompare(b.id));
 const location=(Array.isArray(script?.world_locations)?script.world_locations:[]).find(l=>l.id===scene?.location_id);
 return {version:CONTINUITY_QC_PROFILE,scene:Number(scene?.scene),characters:profiles,location:location?{id:location.id,name:text(location.name,80),architecture:text(location.architecture,220),landmarks:text(location.landmarks,180),palette:text(location.palette,100),layout:text(location.layout,180)}:null,world:text(script?.world_bible,800),visual_prompt:text(scene?.visual_prompt,2000)};
}
export async function continuityFingerprint(manifest){
 const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(canonical(manifest)));
 return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("");
}
export function resolveSceneCast(script,scene){
 const all=Array.isArray(script?.characters)?script.characters:[];
 const explicit=Array.isArray(scene?.character_ids)?ids(scene.character_ids):null;
 const words=v=>String(v||"").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();
 const combined=" "+words(String(scene?.voiceover||"")+" "+String(scene?.visual_prompt||""))+" ";
 if(explicit&&(!explicit.length||all.some(c=>explicit.includes(c?.id))))return all.filter(c=>explicit.includes(c?.id)).slice(0,5);
 return all.filter(c=>words(c?.name)&&combined.includes(" "+words(c.name)+" ")).slice(0,5);
}
export async function inspectSceneContinuity(script,scene,meta){
 const errors=[],warnings=[];
 const strict=script?._world_continuity?.version==="world-continuity-v1"&&script?._equipment_continuity?.version==="equipment-continuity-v1";
 const cast=resolveSceneCast(script,scene),expected=sceneContinuityManifest(script,scene,cast);
 const fingerprint=await continuityFingerprint(expected);
 if(!meta||meta.continuity_qc_profile!==CONTINUITY_QC_PROFILE){
  (strict?errors:warnings).push("CONTINUITY_METADATA_MISSING");
  return {passed:!errors.length,errors,warnings,fingerprint,visual_identity_verified:false};
 }
 if(meta.continuity_fingerprint!==fingerprint)errors.push("STALE_CHARACTER_OR_WORLD_STATE");
 if(canonical(ids(meta.character_ids))!==canonical(ids(cast.map(c=>c.id))))errors.push("CAST_METADATA_MISMATCH");
 if((meta.location_id||null)!==(scene.location_id||null))errors.push("LOCATION_METADATA_MISMATCH");
 if(meta.image_profile!=="portrait-9x16-v1"||!Number.isInteger(meta.width)||!Number.isInteger(meta.height)||meta.width<480||meta.height<854||Math.abs(meta.width/meta.height-9/16)>.005)errors.push("INVALID_PORTRAIT_METADATA");
 if(!/^[a-f0-9]{64}$/.test(meta.content_sha256||""))errors.push("ASSET_HASH_MISSING");
 const character_evidence=inspectCharacterEvidence(script,scene,meta,cast);
 errors.push(...character_evidence.errors);warnings.push(...character_evidence.warnings);
 if(meta.continuity_mode==="text-fallback")warnings.push("REFERENCE_CONDITIONING_FALLBACK");
 if(cast.length>1&&!meta.group_reference_verified)warnings.push("GROUP_REFERENCE_UNVERIFIED");
 return {passed:!errors.length,errors,warnings,fingerprint,character_evidence,visual_identity_verified:false};
}

// Additional evidence without changing historical fingerprints or treating metadata as visual proof.
export function inspectCharacterEvidence(script,scene,meta,cast=resolveSceneCast(script,scene)){
 const warnings=[],errors=[];
 const expected=sceneContinuityManifest(script,scene,cast).characters;
 const castIds=expected.map(c=>c.id);
 const explicit=Array.isArray(scene?.character_ids)?scene.character_ids:null;
 if(explicit&&explicit.some(id=>!Array.isArray(script?.characters)||!script.characters.some(c=>c?.id===id)))warnings.push('UNKNOWN_EXPLICIT_CAST_ID');
 const equipment=meta?.character_equipment;
 let equipmentVerified=false;
 if(equipment&&typeof equipment==='object'&&!Array.isArray(equipment)){
  const actualIds=Object.keys(equipment).sort();
  if(canonical(actualIds)!==canonical([...castIds].sort()))errors.push('EQUIPMENT_CAST_MISMATCH');
  else{
   equipmentVerified=expected.every(c=>{
    const state=equipment[c.id];
    return state&&['outfit','equipment','condition'].every(k=>text(state[k],k==='condition'?90:180)===c.equipment[k]);
   });
   if(!equipmentVerified)errors.push('EQUIPMENT_SNAPSHOT_MISMATCH');
  }
 }else if(castIds.length)warnings.push('EQUIPMENT_SNAPSHOT_UNAVAILABLE');
 const references=meta?.individual_reference_ids;
 let referenceIds=[];
 if(Array.isArray(references)){
  referenceIds=ids(references);
  if(references.length!==referenceIds.length||referenceIds.some(id=>!castIds.includes(id))||(meta.individual_reference_count!==undefined&&meta.individual_reference_count!==referenceIds.length))errors.push('INDIVIDUAL_REFERENCE_METADATA_MISMATCH');
 }else if(castIds.length)warnings.push('INDIVIDUAL_REFERENCE_METADATA_UNAVAILABLE');
 const referenceCoverage=castIds.length?referenceIds.length/castIds.length:null;
 return {errors,warnings,cast_count:castIds.length,equipment_snapshot_verified:equipmentVerified,individual_reference_coverage:referenceCoverage,group_reference_reported:meta?.group_reference_verified===true,visual_identity_verified:false};
}
export function summarizeCharacterEvidence(scenes){
 const rows=Array.isArray(scenes)?scenes:[];
 const named=rows.filter(r=>r.character_evidence?.cast_count>0);
 return {profile:'character-evidence-v3',scenes:rows.length,named_cast_scenes:named.length,equipment_verified_scenes:named.filter(r=>r.character_evidence.equipment_snapshot_verified).length,fully_individual_conditioned_scenes:named.filter(r=>r.character_evidence.individual_reference_coverage===1).length,group_reference_reported_scenes:named.filter(r=>r.character_evidence.group_reference_reported).length,scenes_with_warnings:rows.filter(r=>r.warnings?.length).length,visual_identity_verified:false};
}
