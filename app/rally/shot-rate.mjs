// The thumb, the court and the CSS gradient all interpolate the same sRGB stops.
// Opponent return rates use a neutral slate scale instead of inverted red-for-low.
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
const rgb = (channels) => `rgb(${channels.join(', ')})`

export const rateGradient = `linear-gradient(to right, ${myColors.map((c, i) => rgb(c) + ' ' + i * 50 + '%').join(', ')})`
export const opponentRateGradient = `linear-gradient(to right, ${opponentColors.map((c, i) => rgb(c) + ' ' + i * 50 + '%').join(', ')})`
export const rateGradientFor = (mine = true) => (mine ? rateGradient : opponentRateGradient)

export function rateColor(rate, mine = true) {
  if (rate == null) return '#9aa7a0'
  const palette = mine ? myColors : opponentColors
  const lower = rate < 50 ? 0 : 1
  const fraction = (rate - lower * 50) / 50
  return rgb(palette[lower].map((from, i) => Math.round(from + (palette[lower + 1][i] - from) * fraction)))
}
