import test from "node:test";
import assert from "node:assert/strict";
import { inspectScriptQuality } from "../src/index.js";
const phrases=[
 "Kenji heard the last alarm echo across the station.",
 "He stepped through the door as the lights went dark.",
 "A broken drone drifted silently above the empty tracks.",
 "He reached for its glowing core and saw a hidden map.",
 "The map pointed underground where his sister waited."
];
const project={duration_seconds:25,episode_number:22};
const continuation={previous_narration:"Earlier that night the city lost power during the storm.",previous_characters:[{id:"kenji"}]};
function valid(){return {title:"Part 22: The hidden map",narration:phrases.join(" "),scenes:phrases.map((voiceover,i)=>({scene:i+1,duration_seconds:5,voiceover,visual_prompt:"Cinematic view of distinct location "+(i+1),on_screen_text:""})),characters:[{id:"kenji"}],series_summary:"Kenji follows the map.",ending_state:"He enters the underground tunnel."};}
test("complete script accepted",()=>assert.equal(inspectScriptQuality(valid(),project,continuation).passed,true));
test("missing narration fragment rejected",()=>{const s=valid();s.scenes[2].voiceover="Different words";assert.ok(inspectScriptQuality(s,project,continuation).errors.includes("NARRATION_SCENE_MISMATCH"));});
test("reordered scenes rejected",()=>{const s=valid();[s.scenes[0],s.scenes[1]]=[s.scenes[1],s.scenes[0]];assert.ok(inspectScriptQuality(s,project,continuation).errors.includes("SCENE_ORDER_1"));});
test("repeated visual rejected",()=>{const s=valid();s.scenes[1].visual_prompt=s.scenes[0].visual_prompt;assert.ok(inspectScriptQuality(s,project,continuation).errors.includes("DUPLICATE_VISUAL_PROMPT_2"));});
test("wrong episode number rejected",()=>{const s=valid();s.title="Part 21: Wrong";assert.ok(inspectScriptQuality(s,project,continuation).errors.includes("INCORRECT_EPISODE_NUMBER"));});
test("recycled prior episode rejected",()=>assert.ok(inspectScriptQuality(valid(),project,{...continuation,previous_narration:valid().narration}).errors.includes("PREVIOUS_EPISODE_RECYCLED")));
test("changed cast warned",()=>{const s=valid();s.characters=[];assert.ok(inspectScriptQuality(s,project,continuation).warnings.includes("ESTABLISHED_CAST_CHANGED"));});
test("oversized narration rejected",()=>{const s=valid();s.narration="x".repeat(2001);assert.ok(inspectScriptQuality(s,project,continuation).errors.includes("TTS_CHARACTER_LIMIT"));});
test("missing continuation state rejected",()=>{const s=valid();s.ending_state="";assert.ok(inspectScriptQuality(s,project,continuation).errors.includes("MISSING_CONTINUITY_STATE"));});
