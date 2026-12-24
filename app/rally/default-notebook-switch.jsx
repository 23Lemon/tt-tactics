import { useId } from 'react'

export function DefaultNotebookSwitch({ checked, onToggle, error = '', className = '' }) {
  const titleId = useId()
  const descId = useId()
  return (
    <div className={`rally-switch-wrap ${className}`.trim()}>
      <button
        type="button"
        role="switch"
        aria-checked={Boolean(checked)}
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="rally-switch-row"
        onClick={onToggle}
      >
        <span className="rally-switch-copy">
          <span id={titleId} className="rally-switch-title">默认进入套路笔记本</span>
          <small id={descId} className="rally-switch-desc">下次打开网站时生效</small>
        </span>
        <span className="rally-switch-track" aria-hidden="true">
          <span className="rally-switch-thumb"/>
        </span>
      </button>
      {error && <p className="rally-switch-error" role="status">{error}</p>}
    </div>
  )
}
