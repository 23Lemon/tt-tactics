import { useMemo } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { routineRoutes } from '../../lib/table-tennis/catalog.mjs'
import { groupRoutineRoutes, routeCountSummary } from './route-structure.mjs'
import './route-group-nav.css'

export default function RouteGroupNav({
  context,
  routes: routesProp,
  activeRoute = 0,
  routeChecks,
  onSelect,
  onReorder,
  onRemove,
  onAddResponse,
  onAddIncoming,
  onAddMyReceive,
  canAdd = false,
  reordering = false,
  compact = false,
  missingRoute = false,
}) {
  const mode = context?.mode ?? 'serve'
  const routes = useMemo(
    () => routesProp ?? routineRoutes(context?.steps ?? []),
    [routesProp, context?.steps],
  )
  const stepsForSummary = useMemo(() => {
    if (!routes.length) return []
    const [serve, ...primary] = routes[0]
    if (!serve) return []
    const alternatives = routes.slice(1).map(r => r.slice(1))
    const cleanServe = { ...serve }
    delete cleanServe.alternatives
    return alternatives.length ? [{ ...cleanServe, alternatives }, ...primary] : [cleanServe, ...primary]
  }, [routes])

  const summary = useMemo(() => routeCountSummary(stepsForSummary, mode), [stepsForSummary, mode])
  const groups = useMemo(() => groupRoutineRoutes(context, routes), [context, routes])

  const activeGroupIndex = Math.max(
    0,
    groups.findIndex(group => group.items.some(item => item.routeIndex === activeRoute)),
  )
  const activeGroup = groups[activeGroupIndex] ?? groups[0]
  const totalRoutes = routes.length
  const planNoun = mode === 'receive' ? '第四板方案' : '第三板方案'
  const incomingNoun = mode === 'receive' ? '来球组合' : '对手接发'

  if (!groups.length && !missingRoute) return null

  return (
    <section
      className={`route-group-nav${compact ? ' is-compact' : ''}`}
      aria-label="多线路与方案管理"
    >
      <div className="route-group-header">
        <span className="route-group-summary">{summary.label}</span>
        {onReorder && activeGroup?.items.length > 1 && (
          <span className="route-group-hint">按个人偏好排序</span>
        )}
      </div>

      {missingRoute && (
        <p className="route-group-warning" role="status">
          原线路已移除，可点下方线路继续查看。
        </p>
      )}

      {groups.length > 1 ? (
        <div className="route-incoming-tabs" role="tablist" aria-label={`切换${incomingNoun}`}>
          {groups.map((group, idx) => {
            const selected = idx === activeGroupIndex
            const hasError = routeChecks && group.items.some(item => routeChecks[item.routeIndex]?.error)
            return (
              <button
                key={group.key}
                type="button"
                role="tab"
                aria-selected={selected}
                className="route-incoming-tab"
                data-error={hasError ? 'true' : undefined}
                onClick={() => {
                  if (!selected && group.items[0]) onSelect(group.items[0].routeIndex)
                }}
              >
                <span className="route-incoming-title">{group.compactTitle}</span>
                <span className="route-incoming-badge">{group.countLabel}</span>
              </button>
            )
          })}
        </div>
      ) : activeGroup && (
        <div className="route-incoming-single">
          <span className="route-incoming-single-label">
            {mode === 'receive' ? '当前来球' : '对手接发'}
          </span>
          <strong>{activeGroup.title}</strong>
          <span className="route-incoming-badge">{activeGroup.countLabel}</span>
        </div>
      )}

      {activeGroup && (
        <div className="route-plan-list" role="list" aria-label={`${activeGroup.title}的${planNoun}`}>
          {activeGroup.items.map((item, idx) => {
            const isCurrent = item.routeIndex === activeRoute
            const check = routeChecks?.[item.routeIndex]
            const canMoveUp = Boolean(onReorder) && idx > 0
            const canMoveDown = Boolean(onReorder) && idx < activeGroup.items.length - 1
            const showPriority = activeGroup.items.length > 1

            return (
              <div
                key={item.routeIndex}
                role="listitem"
                className="route-plan-row"
                data-current={isCurrent ? 'true' : undefined}
                data-error={check?.error ? 'true' : undefined}
                data-incomplete={check && !check.error && !check.complete ? 'true' : undefined}
              >
                <button
                  type="button"
                  className="route-plan-select"
                  aria-current={isCurrent ? 'true' : undefined}
                  onClick={() => onSelect(item.routeIndex)}
                >
                  <span className="route-plan-rank" data-primary={showPriority && item.rank === 1 ? 'true' : undefined}>
                    {item.rank}
                  </span>
                  <span className="route-plan-copy">
                    <span className="route-plan-headline">
                      <strong>{item.planLabel}</strong>
                      {showPriority && item.rank === 1 && (
                        <span className="route-plan-tag is-primary">首选</span>
                      )}
                      {check?.error && <span className="route-plan-tag is-error">待调整</span>}
                      {check && !check.error && !check.complete && (
                        <span className="route-plan-tag is-pending">待选完</span>
                      )}
                    </span>
                    {item.hasFollowup && (
                      <span className="route-plan-followup">续：{item.followupLabel}</span>
                    )}
                  </span>
                </button>

                {(showPriority && onReorder) || (onRemove && totalRoutes > 1) ? (
                  <div className="route-plan-controls">
                    {showPriority && onReorder && (
                      <>
                        <button
                          type="button"
                          className="route-plan-icon-btn"
                          aria-label={`提高优先级：${item.planLabel}`}
                          title="提高优先级"
                          disabled={!canMoveUp || reordering}
                          onClick={() => onReorder(item.routeIndex, 'up')}
                        >
                          <ArrowUp size={15} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="route-plan-icon-btn"
                          aria-label={`降低优先级：${item.planLabel}`}
                          title="降低优先级"
                          disabled={!canMoveDown || reordering}
                          onClick={() => onReorder(item.routeIndex, 'down')}
                        >
                          <ArrowDown size={15} aria-hidden="true" />
                        </button>
                      </>
                    )}
                    {onRemove && totalRoutes > 1 && (
                      <button
                        type="button"
                        className="route-plan-icon-btn is-danger"
                        aria-label={`移除方案：${item.planLabel}`}
                        title="移除此方案"
                        disabled={reordering}
                        onClick={() => onRemove(item.routeIndex)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      )}

      {canAdd && (onAddResponse || onAddIncoming || onAddMyReceive) && (
        <div className="route-group-actions">
          {onAddResponse && (
            <button type="button" className="route-group-add-btn is-primary" onClick={onAddResponse}>
              <Plus size={14} aria-hidden="true" />
              同来球加方案
            </button>
          )}
          {onAddIncoming && (
            <button type="button" className="route-group-add-btn" onClick={onAddIncoming}>
              <Plus size={14} aria-hidden="true" />
              {mode === 'receive' ? '新增对手第三板' : '新增对手接发'}
            </button>
          )}
          {mode === 'receive' && onAddMyReceive && (
            <button type="button" className="route-group-add-btn" onClick={onAddMyReceive}>
              <Plus size={14} aria-hidden="true" />
              新增我方接发
            </button>
          )}
        </div>
      )}
    </section>
  )
}
