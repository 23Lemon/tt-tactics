// Drawing coordinates are centimetres. The slight elevation projection applies
// only to the introductory illustration, so tabletop hit targets stay rectangular.
const rise = [0.16, -0.215]
const displayNetHeight = 25
const floor = -76
const apron = -13
const legInset = 6
const netWidth = displayNetHeight * rise[0]

function at(x, y, z = 0) {
  return [x + z * rise[0], y + z * rise[1]]
}

function line(...points) {
  return 'M' + points.map(point => point.join(' ')).join('L')
}

function Leg({ x, y, hidden = false }) {
  return <path
    d={line(at(x, y, apron), at(x, y, floor))}
    fill="none" stroke={hidden ? 'var(--tt-line)' : '#34574b'}
    strokeWidth={hidden ? 1.35 : 3.2} strokeLinecap="round"
    strokeDasharray={hidden ? '2 2' : undefined} opacity={hidden ? 0.39 : 1}
  />
}

export function CourtUndercarriage({ width, height }) {
  return <g data-geometry="undercarriage" aria-hidden="true">
    <Leg x={legInset} y={legInset}/>
    <Leg x={legInset} y={height - legInset}/>
    <Leg x={width - legInset} y={height - legInset}/>
    <path fill="#28312f" d={line(at(0, 0), at(0, height), at(0, height, apron), at(0, 0, apron)) + 'Z'}/>
    <path fill="#111817" d={line(at(0, height), at(width, height), at(width, height, apron), at(0, height, apron)) + 'Z'}/>
  </g>
}

export function CourtHiddenLeg({ width }) {
  return <g data-geometry="hidden-leg" aria-hidden="true">
    <Leg x={width - legInset} y={legInset} hidden/>
  </g>
}

export function WorkbenchNet({ half, height, mesh, illustrated }) {
  const overhang = illustrated ? 9 : 0
  const ends = [-overhang, height + overhang]
  const [start, end] = ends.map(y => at(half, y))
  const [topStart, topEnd] = ends.map(y => illustrated ? at(half, y, displayNetHeight) : [half + netWidth, y])
  const face = line(start, end, topEnd, topStart) + 'Z'
  return <g data-geometry="workbench-net" aria-hidden="true">
    <defs>
      <pattern id={mesh} width="2.2" height="3.5" patternUnits="userSpaceOnUse" patternTransform="translate(0 .4) skewY(-12)">
        <path d="M0 3.5V0H2.2" fill="none" stroke="#bdd8cc" strokeWidth=".65" opacity=".8"/>
      </pattern>
    </defs>
    {illustrated && ends.map((y, index) => <path key={y} data-geometry="net-clamp"
      d={line(at(half - 3, y), at(half + 2, y), at(half + 2, index === 0 ? 1 : height - 1))}
      fill="none" stroke="#142d26" strokeWidth="1.65" strokeLinejoin="round" strokeLinecap="round"
    />)}
    <path d={face} fill="#679d87" fillOpacity=".62"/>
    <path data-geometry="net-mesh" d={face} fill={`url(#${mesh})`}/>
    <path d={line(start, end)} fill="none" stroke="#192f28" strokeWidth=".75"/>
    <path d={line(topStart, topEnd)} fill="none" stroke="#dce9e0" strokeWidth=".9"/>
    {illustrated && <g data-geometry="net-posts">
      <path d={line(start, topStart) + line(end, topEnd)} fill="none" stroke="#18382e" strokeWidth="1.85" strokeLinecap="round"/>
      <path d={line(at(half, ends[0], displayNetHeight + 1.5), topStart) + line(at(half, ends[1], displayNetHeight + 1.5), topEnd)}
        fill="none" stroke="#7fa799" strokeWidth="1.65" strokeLinecap="round"/>
    </g>}
  </g>
}

// ITTF Laws §2.1.4 and §2.1.6: the boundary is 2 cm, the doubles centre line 3 mm.
export function CourtMarkings({ width, height }) {
  const border = 2
  const centre = 0.3
  const rim = `M0 0H${width}V${height}H0Z M${border} ${border}H${width - border}V${height - border}H${border}Z`
  return <g fill="#fff" aria-hidden="true">
    <path data-geometry="white-border" d={rim} fillRule="evenodd"/>
    <rect data-geometry="white-centre" x={border} y={(height - centre) / 2} width={width - 2 * border} height={centre}/>
  </g>
}
