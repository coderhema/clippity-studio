import { parseMultiCut, planFromReference } from "./cut-plan.js"
const clips2 = [{ duration: 6, name: "a" }, { duration: 8, name: "b" }]
const clips1 = [{ duration: 60 }]
const cases: [string, string][] = [
  ["first 5s of clip 1 with VHS, then 0:02-0:06 of clip 2 with fisheye", "2"],
  ["clip 1 with kaleidoscope", "2"],
  ["remove 0:02-0:04", "1"],
  ["@clip2 with trip", "2"],
  ["join both clips", "2"],
  ["clip 9 with vhs", "2"],
  ["0:05-0:12", "1"],
  ["cut out 0:10-0:20, add fisheye to the first clip", "2"],
  ["give clip 2 a vhs look and clip 1 a void effect", "2"],
  ["make it dreamy", "1"],
  ["use the last 3 seconds of the second clip with wigglegram", "2"],
  ["0:01-0:03 with mirror, 0:04-0:06 with glitch, 0:07-0:09 with black and white", "1"],
  ["clip 1 no effects, clip 2 with vhs", "2"],
  ["first clip 0:00-0:02, second clip 0:01-0:03 with bars", "2"],
  ["slow the whole thing to 0.5x", "2"],
  ["play clip 2 in reverse with a whip pan", "2"],
  ["first 2s of clip 1 punch in, then clip 2 with handheld shake and a dissolve", "2"],
  ["clip 1 at 2x speed, dip to black before clip 2", "2"],
  ["fast forward clip 2", "2"],
  ["montage of both clips with white flash", "2"],
  ["splice in the first 3 seconds of clip 2 as b-roll", "2"],
]
for (const [text, which] of cases) {
  const clips = which === "2" ? clips2 : clips1
  console.log(JSON.stringify(text), "\n  ->", JSON.stringify(parseMultiCut(text, clips)))
}
console.log("REF ->", JSON.stringify(planFromReference(clips2, { duration: 10, cuts: [0, 2, 5, 10] }, "match the cuts like the reference")))
const refCases = [
  "@clip1 look like this https://example.com/ref.mp4 match the cuts",
  "i want @clip1 to look like this https://example.com/ref.mp4 match the cuts",
  "match the cuts",
  "match the cuts, 2x speed",
  "clip 1 like the reference with vhs",
]
for (const text of refCases) {
  const parsed = parseMultiCut(text, clips1)
  console.log("REF-PARSE", JSON.stringify(text), "->", parsed === null ? "null (falls through to reference/model)" : JSON.stringify(parsed))
}
const refPlain = planFromReference(clips2, { duration: 10, cuts: [0, 2, 5, 10] }, "match the cuts of the reference", [{ slug: "beat-sync", name: "Beat", summary: "" }, { slug: "vhs", name: "VHS", summary: "", score: 0.9 }])
console.log("REF-NOLOOK ->", JSON.stringify(refPlain.segments.map((s) => `${s.source}:${s.start}-${s.end}${s.effect ? ":" + s.effect : ""}`)))
const refLook = planFromReference(clips2, { duration: 10, cuts: [0, 2, 5, 10] }, "make it look like the reference", [{ slug: "beat-sync", name: "Beat", summary: "" }, { slug: "vhs", name: "VHS", summary: "", score: 0.9 }])
console.log("REF-LOOK ->", JSON.stringify(refLook.segments.map((s) => `${s.source}:${s.start}-${s.end}${s.effect ? ":" + s.effect : ""}`)))