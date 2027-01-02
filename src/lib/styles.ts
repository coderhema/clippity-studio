// The look deck. The first nine are curated pointers into Eyecandy (https://eyecannndy.com); the rest
// are built in-house. The card thumbnails in public/styles/ are rendered from our own demo clip.
export type Look = 'vhs' | 'bars'

export type Style = { slug: string; name: string; summary: string; edit: string; tags: string[]; look?: Look }

export const ACCENTS: Record<string, string> = {
  vhs: '#C2409B',
  'aspect-ratio-switch': '#F08A3C',
  fisheye: '#1A73F2',
  kaleidoscope: '#7B61FF',
  'slit-scan': '#E02D6B',
  wigglegram: '#00A8D6',
  morphing: '#E8636B',
  trip: '#A100F2',
  void: '#6B7280',
  'glitch': '#00E5FF',
  'film': '#B8834A',
  'golden': '#FFB52E',
  'dream': '#FF9EC2',
  'night-vision': '#39FF14',
  'thermal': '#FF4A1C',
  'pixelate': '#22C55E',
  'sketch': '#D1D5DB',
  'neon': '#FC087D',
  'spin': '#14B8A6',
  'zoom': '#EAB308',
  'bloom': '#FFD166',
  'vivid': '#00D4A0',
  'teal-orange': '#0FA3B1',
  'duotone': '#3B82F6',
  'posterize': '#F97316',
  'emboss': '#94A3B8',
  'chroma-shift': '#E879F9',
  'arctic': '#7DD3FC',
  'matte': '#C4A484',
  'negative': '#6366F1',
  'vignette': '#475569',
}

/** Motion effects that only make sense while cutting: stateful frame tricks, not still looks. */
export const MOTION_EFFECTS: { slug: string; name: string; summary: string }[] = [
  { slug: 'punch-in', name: 'Punch in', summary: 'Snap zoom for emphasis' },
  { slug: 'shake', name: 'Shake', summary: 'Handheld camera jitter' },
  { slug: 'freeze-frame', name: 'Freeze frame', summary: 'Hold one frame still' },
  { slug: 'flicker', name: 'Flicker', summary: 'Unstable lamp brightness' },
  { slug: 'zoom-pulse', name: 'Zoom pulse', summary: 'Breathing push in and out' },
]

// Only the original nine looks are curated from Eyecandy; the rest are built in-house.
const EYECANDY = new Set(['vhs', 'aspect-ratio-switch', 'fisheye', 'kaleidoscope', 'slit-scan', 'wigglegram', 'morphing', 'trip', 'void'])
export const hasEyecandy = (s: Style) => EYECANDY.has(s.slug)
export const styleUrl = (s: Style) => `https://eyecannndy.com/technique/${s.slug}`

export const STYLES: Style[] = [
  { slug: 'vhs', name: 'VHS', summary: 'Found-tape texture', edit: 'Boost saturation, soften, add scanlines and slight shake.', tags: ['retro', 'vintage', 'nostalgic', '90s', 'old', 'tape', 'lofi', 'raw'], look: 'vhs' },
  { slug: 'aspect-ratio-switch', name: 'Aspect ratio switch', summary: 'Reframe mid-clip', edit: 'Add bars or crop on the beat, then open back up for the payoff.', tags: ['cinematic', 'film', 'movie', 'dramatic', 'reveal', 'trailer', 'bars'], look: 'bars' },
  { slug: 'fisheye', name: 'Fisheye', summary: 'Bulging wide lens', edit: 'Apply lens distortion and keep the subject near the centre.', tags: ['skate', 'hype', 'street', 'energy', 'music', 'funny', 'bold'] },
  { slug: 'kaleidoscope', name: 'Kaleidoscope', summary: 'Mirrored patterns', edit: 'Mirror a slice of the frame around the centre for a transition.', tags: ['psychedelic', 'music', 'pattern', 'abstract', 'festival'] },
  { slug: 'slit-scan', name: 'Slit scan', summary: 'Time smeared across space', edit: 'Offset each row of the frame by a few frames.', tags: ['experimental', 'abstract', 'glitch', 'motion', 'dance', 'art'] },
  { slug: 'wigglegram', name: 'Wigglegram', summary: '3D-like wobble', edit: 'Ping-pong between two or three nearby angles, quickly.', tags: ['fun', 'playful', 'y2k', 'loop', 'photo', 'party', 'fashion'] },
  { slug: 'morphing', name: 'Morphing', summary: 'One shape becomes another', edit: 'Match two subjects in frame and blend between them on the cut.', tags: ['transition', 'smooth', 'transform', 'surreal', 'before', 'after'] },
  { slug: 'trip', name: 'Trip', summary: 'Altered perception', edit: 'Layer echo trails, colour drift and a slow zoom.', tags: ['dreamy', 'woozy', 'psychedelic', 'surreal', 'night', 'party'] },
  { slug: 'void', name: 'Void', summary: 'Empty dream space', edit: 'Isolate the subject and replace the background with a flat field.', tags: ['minimal', 'minimalist', 'clean', 'calm', 'product', 'dreamy'] },
  { slug: 'glitch', name: 'Glitch', summary: 'RGB split and datamosh noise', edit: 'Split the colour channels, smear frames together and dust it with digital noise.', tags: ['broken', 'tech', 'cyber', 'digital', 'error', 'corrupt', 'vaporwave', 'glitchy'] },
  { slug: 'film', name: 'Vintage film', summary: 'Warm sepia film stock', edit: 'Sepia colour matrix, soft grain, a gentle vignette and a touch of contrast.', tags: ['sepia', 'vintage film', 'classic', 'memory', 'home movie', 'film', 'super8', '8mm'] },
  { slug: 'golden', name: 'Golden hour', summary: 'Warm sunset grade', edit: 'Push the highlights warm and gold, lift the shadows and soften with a vignette.', tags: ['warm', 'sunset', 'sun', 'summer', 'gold', 'golden hour', 'wedding', 'romantic'] },
  { slug: 'dream', name: 'Dream glow', summary: 'Soft hazy bloom', edit: 'Blur the frame, lift the brightness and tint the shadows pink and blue.', tags: ['soft', 'hazy', 'ethereal', 'sleepy', 'glow', 'fantasy', 'romantic', 'aesthetic'] },
  { slug: 'night-vision', name: 'Night vision', summary: 'Green low-light camera', edit: 'Crush the reds, flood the frame green, add grain and a lens vignette.', tags: ['spy', 'military', 'green', 'surveillance', 'night vision', 'finder'] },
  { slug: 'thermal', name: 'Thermal', summary: 'Infrared heat camera', edit: 'Go monochrome, raise contrast and map the tones onto a magma heat palette.', tags: ['heat', 'infrared', 'predator', 'fire', 'hot', 'science', 'thermal camera', 'false color'] },
  { slug: 'pixelate', name: 'Pixelate', summary: 'Chunky 8-bit pixels', edit: 'Average the frame down into large blocks for a retro arcade mosaic.', tags: ['8-bit', '8bit', 'arcade', 'mosaic', 'low res', 'censored', 'game', 'pixels', 'pixel'] },
  { slug: 'sketch', name: 'Sketch', summary: 'Pencil outline drawing', edit: 'Find the edges, invert them and lift the contrast for a hand-drawn line look.', tags: ['drawing', 'pencil', 'comic', 'cartoon', 'line art', 'anime', 'illustration', 'sketch'] },
  { slug: 'neon', name: 'Neon edges', summary: 'Glowing colour outlines', edit: 'Trace every edge, saturate it and cycle the hue so the lines pulse like neon.', tags: ['outline', 'cyberpunk', 'glow', 'club', 'rave', 'electric', 'neon'] },
  { slug: 'spin', name: 'Spin', summary: 'Rolling frame rotation', edit: 'Rotate the frame steadily on a black canvas for a dizzying spiral.', tags: ['rotate', 'rotation', 'dizzy', 'roll', 'falling', 'tilt', 'spinning', 'spin'] },
  { slug: 'zoom', name: 'Slow zoom', summary: 'Ken Burns push-in', edit: 'Creep slowly toward the centre of the frame for a documentary-style push.', tags: ['ken burns', 'push', 'dolly', 'drift', 'slow zoom', 'documentary', 'focus', 'zoom'] },
  { slug: 'bloom', name: 'Bloom', summary: 'Soft highlight glow', edit: 'Blur a copy of the frame and screen it back for a bright halation glow around highlights.', tags: ['bloom', 'glow', 'halation', 'highlight', 'bright', 'light', 'haze', 'radiant'] },
  { slug: 'vivid', name: 'Vivid', summary: 'Punchy colour clarity', edit: 'Sharpen fine detail, lift vibrance and deepen contrast for a crisp, poppy frame.', tags: ['vivid', 'sharp', 'clear', 'vibrant', 'crisp', 'clarity', 'vibrance', 'pop'] },
  { slug: 'teal-orange', name: 'Teal & orange', summary: 'Blockbuster colour grade', edit: 'Push shadows toward teal and highlights toward orange for a cinematic colour split.', tags: ['teal', 'orange', 'grade', 'blockbuster', 'hollywood', 'cinema', 'complementary', 'split'] },
  { slug: 'duotone', name: 'Duotone', summary: 'Two-colour gradient print', edit: 'Drop to grey and map the tones across a cool-shadow to warm-highlight duotone gradient.', tags: ['duotone', 'gradient', 'print', 'poster', 'graphic', 'two-tone', 'risograph', 'map'] },
  { slug: 'posterize', name: 'Posterize', summary: 'Hard step colour bands', edit: 'Quantise each colour channel into five hard steps for screen-print banding.', tags: ['posterize', 'banding', 'quantize', 'comic', 'print', 'screenprint', 'pop', 'levels'] },
  { slug: 'emboss', name: 'Emboss', summary: 'Carved metal relief', edit: 'Run a relief convolution and lift contrast so edges catch the light like stamped metal.', tags: ['emboss', 'relief', 'metal', 'chrome', 'silver', 'carved', 'stamp', 'bas'] },
  { slug: 'chroma-shift', name: 'Chroma shift', summary: 'Lens colour fringing', edit: 'Offset the colour channels for an anamorphic red-cyan fringe around edges.', tags: ['chromatic', 'aberration', 'fringe', 'anamorphic', 'prism', 'lens', 'shift', 'separation'] },
  { slug: 'arctic', name: 'Arctic', summary: 'Cold blue snow grade', edit: 'Cool every channel toward icy blue, flatten saturation, dust with fine snow and add a vignette.', tags: ['arctic', 'cold', 'ice', 'icy', 'winter', 'snow', 'blue', 'frozen'] },
  { slug: 'matte', name: 'Matte film', summary: 'Faded film blacks', edit: 'Lift the blacks, mute the colour and add a touch of grain for a soft faded matte print.', tags: ['matte', 'faded', 'pastel', 'muted', 'analog', 'film', 'flat', 'dusty'] },
  { slug: 'negative', name: 'Negative', summary: 'Inverted film colours', edit: 'Flip every channel to its negative and punch the contrast for a photographic inverse.', tags: ['negative', 'invert', 'inverted', 'opposite', 'xray', 'inverse', 'reversed', 'anti'] },
  { slug: 'vignette', name: 'Vignette', summary: 'Darkened lens edges', edit: 'Draw the eye inward with a deep soft vignette and a small contrast lift.', tags: ['vignette', 'edges', 'dark', 'focus', 'spotlight', 'burn', 'frame', 'corner'] },
]

// Keyword match, not a model. Swap this for your agent: same input, same output.
export async function suggestStyles(prompt: string): Promise<Style[]> {
  const words = prompt.toLowerCase().match(/[a-z0-9]+/g) ?? []
  return STYLES.map((style) => ({
    style,
    score: words.filter((w) => style.tags.includes(w) || style.name.toLowerCase().split(/[ -]/).includes(w)).length,
  }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((r) => r.style)
}
