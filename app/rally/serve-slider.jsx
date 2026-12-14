import { useRef } from 'react'

const thumb = 22

export function ServeSlider({ label, description, value, min, max, step, home, onChange, setPreview }) {
  const gesture = useRef(null)
  const fraction = n => (n - min) / (max - min)
  const near = input => {
    const delta = Math.abs(input.valueAsNumber - home)
    return step === 1 ? delta <= 1 : delta * (input.clientWidth - thumb) / (max - min) <= 7
  }
  function clear(event) {
    const input = event.currentTarget
    gesture.current = null
    input.removeAttribute('data-near')
    setPreview(active => active === input ? null : active)
  }
  function begin(event) {
    const input = event.currentTarget
    input.setPointerCapture(event.pointerId)
    gesture.current = { id: event.pointerId, start: value, changed: performance.now() }
    input.toggleAttribute('data-near', near(input))
    setPreview(input)
  }
  function move(event) {
    const input = event.currentTarget
    if (gesture.current) {
      gesture.current.changed = performance.now()
      input.toggleAttribute('data-near', near(input))
    }
    onChange(input.valueAsNumber)
  }
  function release(event) {
    const input = event.currentTarget
    const drag = gesture.current
    // Pause on a neighbouring step for precise adjustment. Keyboard input never snaps.
    if (drag?.id === event.pointerId && near(input) &&
        (input.valueAsNumber === home || performance.now() - drag.changed < 450) &&
        (drag.start !== home || input.valueAsNumber !== home)) {
      if (input.valueAsNumber !== home) onChange(home)
      navigator.vibrate?.(10)
    }
    clear(event)
  }
  return <label>
    <span>{description}{value === home && <strong className="serve-default">默认</strong>}</span>
    <span className="serve-scale" style={{ '--thumb': thumb + 'px', '--tick': fraction(home) * 100 + '%', '--fill': fraction(value) * 100 + '%' }}>
      <input type="range" aria-label={label} aria-valuetext={description} min={min} max={max} step={step} value={value}
        onPointerDown={begin} onPointerUp={release} onChange={move}
        onPointerCancel={clear} onLostPointerCapture={clear} onBlur={clear}
        onKeyDown={event => {
          if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) setPreview(event.currentTarget)
        }} onKeyUp={clear} />
      <span aria-hidden="true" className="serve-tick" />
    </span>
  </label>
}
