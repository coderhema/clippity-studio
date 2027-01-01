/**
 * Shared style contract between the frontend and the agent.
 *
 * This mirrors the subset of `Style` the UI consumes (slug, name, summary,
 * edit, tags, look). It is duplicated here — not imported from `src/lib` — so
 * the agent stays a self-contained, dependency-light Node program that does
 * not pull the React tree into the Sprite image.
 */
export type Look = 'vhs' | 'bars'

export type Style = {
  slug: string
  name: string
  summary: string
  edit: string
  tags: string[]
  look?: Look
}

/** The 9-style catalogue the UI can display. */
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
]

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
}
