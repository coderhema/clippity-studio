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
  ["clip 1 with glitch, then clip 2 with thermal", "2"],
  ["make it vintage film", "1"],
  ["give clip 2 a golden hour grade and clip 1 night vision", "2"],
  ["clip 1 pixelate, clip 2 pencil sketch, then neon edges", "2"],
  ["first clip spin, second clip slow zoom", "2"],
  ["clip 1 with slide left into clip 2", "2"],
  ["zoom into the next clip", "2"],
  ["iris open from clip 1 to clip 2", "2"],
  ["pixelate transition into clip 2", "2"],
  ["fade to white before clip 2", "2"],
  ["window blinds into clip 2", "2"],
  ["make it dream glow on clip 1", "2"],
  ["handheld shake on clip 2", "2"],
  ["clip 1 with bloom, clip 2 vivid", "2"],
  ["clip 1 teal and orange, clip 2 duotone", "2"],
  ["clip 1 posterize, clip 2 emboss", "2"],
  ["clip 1 chroma shift, clip 2 arctic", "2"],
  ["clip 1 matte pastel, clip 2 negative", "2"],
  ["clip 1 vignette", "1"],
  ["clip 1 freeze frame, clip 2 flicker", "2"],
  ["zoom pulse on clip 1", "1"],
  ["clip 1 with circle crop into clip 2", "2"],
  ["fade to grey before clip 2", "2"],
  ["diagonal top right into clip 2", "2"],
  ["wipe top-left into clip 2", "2"],
  ["blinds up into clip 2", "2"],
  ["slice left into clip 2", "2"],
  ["vertical open into clip 2", "2"],
  ["cover right into clip 2", "2"],
  ["reveal up into clip 2", "2"],
  ["smooth wipe down into clip 2", "2"],
  ["make a match cut", "2"],
  ["speed ramp clip 1 at 0:00-0:03", "1"],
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
// GIF / sticker overlays: phrase, kind, position, targeting and negations.
const overlayCases: [string, string][] = [
  ["add a gif of fire", "1"],
  ["add a gif of fire to clip 2", "2"],
  ["giphy party parrot", "1"],
  ["add a sticker of a cat in the top right", "1"],
  ["clip 1 with vhs and a gif of fire, clip 2 with fisheye", "2"],
  ["clip 1 and a gif of a dancing cat, clip 2 with a sticker of a heart on the bottom left", "2"],
  ["montage of both clips with a gif of confetti and vhs", "2"],
  ["add a reaction gif of mind blown to the whole thing", "2"],
  ["shake on clip 1 with a meme of surprised pikachu", "2"],
  ["clip 1 no gifs", "1"],
  ["remove 0:02-0:04 and add a giphy of explosion", "1"],
  ["first 2s of clip 1 with a sticker of a star in the center", "1"],
]
const expectedOverlays: Record<string, { overlay: string; kind: string; pos: string } | null> = {
  "add a gif of fire": { overlay: "fire", kind: "gif", pos: "br" },
  "add a gif of fire to clip 2": { overlay: "fire", kind: "gif", pos: "br" },
  "giphy party parrot": { overlay: "party parrot", kind: "gif", pos: "br" },
  "add a sticker of a cat in the top right": { overlay: "cat", kind: "sticker", pos: "tr" },
  "montage of both clips with a gif of confetti and vhs": { overlay: "confetti", kind: "gif", pos: "br" },
  "add a reaction gif of mind blown to the whole thing": { overlay: "mind blown", kind: "gif", pos: "br" },
  "first 2s of clip 1 with a sticker of a star in the center": { overlay: "star", kind: "sticker", pos: "center" },
  "clip 1 no gifs": null,
}
let overlayFails = 0
for (const [text, which] of overlayCases) {
  const clips = which === "2" ? clips2 : clips1
  const out = parseMultiCut(text, clips) ?? []
  const want = expectedOverlays[text]
  const ok =
    out.length > 0 &&
    (want === undefined ||
      (want === null
        ? out.every((s) => s.overlay === undefined)
        : out.every((s) => s.overlay === want.overlay && (s.overlayKind ?? "gif") === want.kind && (s.overlayPosition ?? "br") === want.pos)))
  if (text.startsWith("clip 1 with vhs and a gif of fire")) {
    const [a, b] = out
    console.log(ok ? "OVERLAY OK" : "OVERLAY FAIL", JSON.stringify(text), "->", JSON.stringify(out.map((s) => [s.effect, s.overlay, s.overlayKind, s.overlayPosition])))
    if (!(a?.overlay === "fire" && a.effect === "vhs" && b && b.overlay === undefined && b.effect === "fisheye")) overlayFails += 1
    continue
  }
  if (text.startsWith("clip 1 and a gif of a dancing cat")) {
    const [a, b] = out
    const good = a?.overlay === "dancing cat" && b?.overlay === "heart" && b.overlayKind === "sticker" && b.overlayPosition === "bl"
    console.log(good ? "OVERLAY OK" : "OVERLAY FAIL", JSON.stringify(text), "->", JSON.stringify(out.map((s) => [s.overlay, s.overlayKind, s.overlayPosition])))
    if (!good) overlayFails += 1
    continue
  }
  if (text.startsWith("remove 0:02-0:04 and add a giphy")) {
    const good = out.length === 2 && out.every((s) => s.overlay === "explosion")
    console.log(good ? "OVERLAY OK" : "OVERLAY FAIL", JSON.stringify(text), "->", JSON.stringify(out.map((s) => [s.start, s.end, s.overlay])))
    if (!good) overlayFails += 1
    continue
  }
  console.log(ok ? "OVERLAY OK" : "OVERLAY FAIL", JSON.stringify(text), "->", JSON.stringify(out.map((s) => s.overlay ?? null)))
  if (!ok) overlayFails += 1
}
const refGif = planFromReference(clips2, { duration: 10, cuts: [0, 2, 5, 10] }, "match the cuts with a gif of fire top left")
const refGifOk = refGif.segments.every((s) => s.overlay === "fire" && s.overlayPosition === "tl")
console.log(refGifOk ? "OVERLAY OK" : "OVERLAY FAIL", "planFromReference overlay ->", JSON.stringify(refGif.segments.map((s) => [s.overlay, s.overlayPosition])))
if (!refGifOk) overlayFails += 1
console.log(overlayFails === 0 ? "ALL OVERLAY CASES PASS" : `${overlayFails} OVERLAY CASES FAILED`)
if (overlayFails > 0) process.exitCode = 1