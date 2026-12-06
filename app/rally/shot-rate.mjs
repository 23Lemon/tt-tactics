// The thumb, the court and the CSS gradient all interpolate the same sRGB stops.
const colors = [
  [246, 115, 105],
  [243, 194, 91],
  [85, 210, 143],
]
const rgb = (channels) => `rgb(${channels.join(', ')})`

export const rateGradient = `linear-gradient(to right, ${colors.map((c, i) => rgb(c) + ' ' + i * 50 + '%').join(', ')})`

export function rateColor(rate) {
  if (rate == null) return '#aeb9b3'
  const lower = rate < 50 ? 0 : 1
  const fraction = (rate - lower * 50) / 50
  return rgb(colors[lower].map((from, i) => Math.round(from + (colors[lower + 1][i] - from) * fraction)))
}
