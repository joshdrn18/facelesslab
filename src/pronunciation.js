// Deterministic, TTS-only pronunciation overrides. Never rewrite canonical scripts.
export function normalizePronunciations(entries) {
  if (!Array.isArray(entries)) return [];
  const seen = new Set(), result = [];
  for (const entry of entries.slice(0, 64)) {
    if (!entry || typeof entry.term !== "string" || typeof entry.spoken !== "string") continue;
    const term = entry.term.trim(), spoken = entry.spoken.trim();
    if (term.length < 2 || term.length > 60 || spoken.length < 2 || spoken.length > 80) continue;
    if (!/^[\p{L}\p{N}][\p{L}\p{N} '’-]*$/u.test(term) || !/^[a-zA-Z][a-zA-Z '-]*$/.test(spoken)) continue;
    const key = term.toLowerCase();
    if (seen.has(key) || key === spoken.toLowerCase()) continue;
    seen.add(key); result.push({term,spoken});
    if (result.length === 24) break;
  }
  return result.sort((a,b)=>b.term.length-a.term.length);
}

export function applyPronunciations(text, entries) {
  const source = String(text ?? ""), dictionary = normalizePronunciations(entries);
  if (!dictionary.length) return {text:source,replacements:0};
  const lookup = new Map(dictionary.map(e=>[e.term.toLowerCase(), e.spoken]));
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const pattern = new RegExp("(?<![\\p{L}\\p{N}_])(?:"+dictionary.map(e=>escape(e.term)).join("|")+")(?![\\p{L}\\p{N}_])","giu");
  let replacements=0;
  const output=source.replace(pattern,match=>{const spoken=lookup.get(match.toLowerCase());if(!spoken)return match;replacements++;return spoken;});
  return {text:output,replacements};
}
