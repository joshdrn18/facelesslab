import test from "node:test";
import assert from "node:assert/strict";
import {applyPronunciations,normalizePronunciations} from "../src/pronunciation.js";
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
