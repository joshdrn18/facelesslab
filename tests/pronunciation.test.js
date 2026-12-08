import test from "node:test";
import assert from "node:assert/strict";
import {applyPronunciations,normalizePronunciations,mergePronunciations,normalizeVoiceNarration,safeCaptionAliases,restoreCaptionText,restoreCaptionWords} from "../src/pronunciation.js";
const cases=[
["Kai and Kaido saw KAI.",[{term:"Kai",spoken:"Kye"}],"Kye and Kaido saw Kye."],
["New Kai meets Kai.",[{term:"Kai",spoken:"Kye"},{term:"New Kai",spoken:"Noo Kye"}],"Noo Kye meets Kye."],
["Kai sees Kye.",[{term:"Kai",spoken:"Kye"},{term:"Kye",spoken:"Kay"}],"Kye sees Kay."],
["Kai!",[{term:"Kai",spoken:"<break>"}],"Kai!"],
["No changes.",null,"No changes."],
["Kai's sword.",[{term:"Kai",spoken:"Kye"}],"Kye's sword."],
["Kai",[{term:"Kai",spoken:"Kye"},{term:"KAI",spoken:"Kay"}],"Kye"]
];
for(const [input,dictionary,expected] of cases) test(input,()=>assert.equal(applyPronunciations(input,dictionary).text,expected));
test("tracks actual replacements",()=>assert.equal(applyPronunciations("Kai, Kai!",[{term:"Kai",spoken:"Kye"}]).replacements,2));
test("bounded dictionary",()=>assert.equal(normalizePronunciations(Array.from({length:30},(_,i)=>({term:"Name "+i,spoken:"Naym"}))).length,24));

const dictionary=[{term:"Aelion",spoken:"Ay lee on"}];
test("established pronunciation takes precedence across episodes",()=>assert.deepEqual(mergePronunciations(dictionary,[{term:"Aelion",spoken:"Alien"},{term:"Kael",spoken:"Kale"}]),[...dictionary,{term:"Kael",spoken:"Kale"}]));
test("canonical text restored only for unambiguous alias",()=>{
  assert.equal(restoreCaptionText("Ay lee on ran.",safeCaptionAliases("Aelion ran.",dictionary)),"Aelion ran.");
  assert.deepEqual(safeCaptionAliases("Aelion and Ay lee on.",dictionary),[]);
  assert.deepEqual(safeCaptionAliases("Aelion and Bert.",[...dictionary,{term:"Bert",spoken:"Ay lee on"}]),[]);
});
test("word timing retained through multiword restoration",()=>{
  const input=[{word:"Ay",start:0,end:.2},{word:"lee",start:.2,end:.4},{word:"on!",start:.4,end:.7}];
  const alias=safeCaptionAliases("Aelion!",dictionary);
  assert.deepEqual(restoreCaptionWords(input,alias),[{word:"Aelion!",start:0,end:.7}]);
  const separated=[input[0],{word:"lee",start:1,end:1.3},input[2]];
  assert.deepEqual(restoreCaptionWords(separated,alias),separated);
});
test("preflight and worker can share normalized narration",()=>assert.equal(normalizeVoiceNarration("Hi—there."),"Hi, there."));
