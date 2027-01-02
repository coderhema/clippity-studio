import { cutClips, detectCuts, probeVideo, styleChain } from "./render.js"
import type { CutSegment } from "./render.js"

const dir = process.env.TEMP + "\\clippity-test"
const a = dir + "\\a.mp4"
const b = dir + "\\b.mp4"
const out = (n: string) => dir + `\\out_${n}.mp4`

async function run(name: string, inputs: { path: string }[], segs: CutSegment[]) {
  try {
    await cutClips(inputs, out(name), segs)
    const info = await probeVideo(out(name))
    console.log(`OK ${name}: ${info.width}x${info.height} ${info.duration.toFixed(2)}s`)
  } catch (e) {
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : e}`)
  }
}

const main = async () => {
  console.log("styleChain fisheye ok:", styleChain("fisheye", 640, 360).length > 0)
  await run("single", [{ path: a }], [{ start: 0.5, end: 2.5 }])
  await run("multi", [{ path: a }, { path: b }], [{ source: 0, start: 0, end: 2 }, { source: 1, start: 1, end: 3 }])
  await run("thirds", [{ path: b }, { path: a }], [{ source: 0, start: 0, end: 1 }, { source: 1, start: 2, end: 3 }])
  await run("fx_punch", [{ path: a }], [{ start: 0.5, end: 1.8, effect: "punch-in" }])
  await run("fx_shake", [{ path: a }], [{ start: 0.5, end: 1.8, effect: "shake" }])
  await run("fx_void", [{ path: a }], [{ start: 0.5, end: 1.8, effect: "void" }])
  await run("fx_fisheye", [{ path: a }], [{ start: 0.5, end: 1.8, effect: "fisheye" }])
  await run("fx_trip", [{ path: b }], [{ start: 0.5, end: 1.8, effect: "trip" }])
  await run("speed_slow", [{ path: a }], [{ start: 0, end: 1, speed: 0.5 }])
  await run("speed_fast", [{ path: a }], [{ start: 0, end: 4, speed: 2 }])
  await run("reverse", [{ path: a }], [{ start: 1, end: 2.5, reverse: true }])
  await run("reverse_slow", [{ path: a }], [{ start: 1, end: 2.5, reverse: true, speed: 0.5 }])
  await run("fade_cuts", [{ path: a }, { path: b }], [{ source: 0, start: 0, end: 1.5 }, { source: 1, start: 0, end: 1.5, transition: "fade" }])
  await run("flash_cuts", [{ path: a }, { path: b }], [{ source: 0, start: 0, end: 1.5 }, { source: 1, start: 0, end: 1.5, transition: "flash" }, { source: 0, start: 2, end: 3.5, effect: "vhs", transition: "flash" }])
  await run("dissolve", [{ path: a }, { path: b }], [{ source: 0, start: 0, end: 1.5, effect: "vhs" }, { source: 1, start: 0, end: 1.5, effect: "shake", transition: "dissolve" }])
  await run("whip", [{ path: a }, { path: b }], [{ source: 0, start: 0, end: 1.5 }, { source: 1, start: 0, end: 1.5, transition: "whip" }, { source: 0, start: 2, end: 3.5, transition: "dissolve" }])
  await run("reuse", [{ path: a }, { path: b }], [{ source: 0, start: 0, end: 1 }, { source: 0, start: 2, end: 2.8, effect: "punch-in" }, { source: 1, start: 0, end: 1.2, reverse: true, transition: "flash" }])
  await run("mixed", [{ path: a }, { path: b }], [{ source: 0, start: 0, end: 1.5, effect: "vhs" }, { source: 1, start: 0, end: 1.5, effect: "kaleidoscope" }, { source: 0, start: 3, end: 4 }])
  console.log("detect a:", JSON.stringify(await detectCuts(a)))
  console.log("detect b:", JSON.stringify(await detectCuts(b)))
  const ref = dir + "\\ref.mp4"
  try {
    console.log("detect ref:", JSON.stringify(await detectCuts(ref)))
  } catch (e) {
    console.log("detect ref skipped:", e instanceof Error ? e.message : e)
  }
}
void main()
