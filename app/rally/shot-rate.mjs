// The thumb, the court and the CSS gradient all interpolate the same sRGB stops.
// Light-surface UI controls use saturated stops; dark-felt court trajectories & PNG exports
// use high-contrast stops (>= 6.5:1 on #23483e) so opponent and my shots stay clearly legible.
const myColors = [
  [214, 96, 86],
  [224, 174, 72],
  [44, 138, 96],
]
const opponentColors = [
  [164, 176, 170],
  [118, 134, 126],
  [76, 94, 86],
]

// High-contrast stops for #23483e dark-green table felt (court SVG + exported PNG):
// - Me (circle): Bright Coral (#ffa296) -> Warm Amber (#ffd166) -> Bright Mint (#6ee7a8)
// - Opponent (rounded square): Pale Mist Ice (#dceaf6) -> Sky Ice (#92d2fb) -> Vivid Sky (#5ec2ff)
const courtMyColors = [
  [255, 162, 150],
  [255, 209, 102],
  [110, 231, 168],
]
const courtOpponentColors = [
  [220, 234, 246],
  [146, 210, 251],
  [94, 194, 255],
]

const rgb = (channels) => `rgb(${channels.join(', ')})`

function interpolateScale(palette, rate) {
  const clamped = Math.max(0, Math.min(100, rate))
  const lower = clamped < 50 ? 0 : 1
  const fraction = (clamped - lower * 50) / 50
  return rgb(palette[lower].map((from, i) => Math.round(from + (palette[lower + 1][i] - from) * fraction)))
}

export const rateGradient = `linear-gradient(to right, ${myColors.map((c, i) => rgb(c) + ' ' + i * 50 + '%').join(', ')})`
export const opponentRateGradient = `linear-gradient(to right, ${opponentColors.map((c, i) => rgb(c) + ' ' + i * 50 + '%').join(', ')})`
export const rateGradientFor = (mine = true) => (mine ? rateGradient : opponentRateGradient)

export function rateColor(rate, mine = true) {
  if (rate == null) return '#9aa7a0'
  return interpolateScale(mine ? myColors : opponentColors, rate)
}

export function courtRateColor(rate, mine = true) {
  if (rate == null) return mine ? '#e4ede8' : '#c9d9e6'
  return interpolateScale(mine ? courtMyColors : courtOpponentColors, rate)
}
