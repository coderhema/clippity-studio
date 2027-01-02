// Curated pointers into Eyecandy (https://eyecannndy.com). Descriptions and recipes are our own;
// the card thumbnails in public/styles/ are trimmed MP4s transcoded from Eyecandy's demo GIFs.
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
}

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
