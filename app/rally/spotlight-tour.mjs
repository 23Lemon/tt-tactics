// Interactive Spotlight Tour state machine — ONLY for 「自己编」 (editor mode).
// Anchors exclusively on main workspace DOM (`data-tour="editor-..."`), never crosses into native <dialog>.

export const EDITOR_TOUR_STEPS = Object.freeze([
  {
    id: 'landing',
    target: '[data-tour="editor-landing"]',
    title: '选择发球方',
    body: '点击「我发球」练一三板，或「我接发」练二四板。点击半台即可开始。',
    interactive: true,
    isSatisfied: ctx => !ctx.atEntry,
  },
  {
    id: 'players',
    target: '[data-tour="editor-players"]',
    title: '设置双方持拍手与胶皮',
    body: '点击这里可随时调整我方与对手的左右手和胶皮，正反手区与侧旋会自动镜像。',
    interactive: false,
    isSatisfied: () => false,
  },
  {
    id: 'serve',
    target: '[data-tour="editor-serve"]',
    title: '选择发球手法与旋转',
    body: '依次点选发球手法和旋转；需要调站位、触球距离或球速时可展开标题右侧的「发球设置」。',
    interactive: true,
    isSatisfied: ctx => !ctx.atEntry && Boolean(ctx.setupFamily && ctx.setupSpin),
  },
  {
    id: 'court',
    target: '[data-tour="editor-court"]',
    title: '在球台上点选发球落点',
    body: '点击高亮半台确定落点；选好后随时可点「球路详情」看二跳和拍形对比。',
    interactive: true,
    isSatisfied: ctx => !ctx.atEntry && ctx.stepCount >= 1 && ctx.serveValid,
  },
  {
    id: 'next',
    target: '[data-tour="editor-next"]',
    title: '进入下一板',
    body: '点底部主按钮切到第 2 板，查看引擎给出的接发建议。',
    interactive: true,
    isSatisfied: ctx => !ctx.atEntry && ctx.active >= 1,
  },
  {
    id: 'decisions',
    target: '[data-tour="editor-decisions"]',
    title: '选择接法与查看推荐理由',
    body: '点击推荐接法即可选定，也可展开「为什么推荐」或点「自选技术」全目录查找。',
    interactive: true,
    isSatisfied: ctx => !ctx.atEntry && ctx.active >= ctx.minimum - 1,
    resolve: ctx => {
      if (!ctx || ctx.atEntry) return null
      if (ctx.active >= ctx.minimum - 1) {
        return { target: '[data-tour="editor-final"]' }
      }
      if (ctx.active >= 1 && ctx.active < ctx.minimum - 1 && ctx.activeStepFilled && ctx.activeStepValid) {
        const nextBoardNum = ctx.active + 2
        const enteringFinal = ctx.active + 1 >= ctx.minimum - 1
        return {
          target: '[data-tour="editor-next"]',
          title: enteringFinal ? '进入末板' : `进入第 ${nextBoardNum} 板`,
          body: enteringFinal
            ? `这一板已选好，点底部主按钮进入末板（第 ${nextBoardNum} 板）。`
            : `第 ${ctx.active + 1} 板已选好，点底部主按钮进入第 ${nextBoardNum} 板。`,
        }
      }
      if (ctx.active >= 2 && ctx.active < ctx.minimum - 1) {
        return {
          target: '[data-tour="editor-decisions"]',
          title: `选择第 ${ctx.active + 1} 板技术`,
          body: '点击推荐技术即可选定，选完后再点底部按钮进入末板。',
        }
      }
      return null
    },
  },
  {
    id: 'final',
    target: '[data-tour="editor-final"]',
    title: '末板预览与加入线路',
    body: '末板点选技术会先预览虚线球路，确认后再加入套路。',
    interactive: true,
    isSatisfied: ctx => !ctx.atEntry && Boolean(ctx.complete) && !ctx.aiming,
    resolve: ctx => {
      if (ctx?.aiming) {
        return {
          target: '[data-tour="editor-final-confirm"]',
          secondaryTarget: '[data-tour="editor-court"]',
          title: '微调落点并加入线路',
          body: '可直接点球台微调预览落点，满意后点底部「＋加入此线路」完成套路。',
        }
      }
      return null
    },
  },
  {
    id: 'save',
    target: '[data-tour="editor-save"]',
    title: '保存到我的笔记',
    body: '线路完成后点「保存套路」存入「我的笔记」，以后可随时回看、分享和记实战。',
    interactive: false,
    isSatisfied: () => false,
  },
])

export function buildEditorTourSteps({ startAtEntry = true } = {}) {
  return startAtEntry
    ? EDITOR_TOUR_STEPS
    : EDITOR_TOUR_STEPS.filter(step => step.id !== 'landing')
}

export function createEditorTourState({ startAtEntry = true, sandboxed = false } = {}) {
  const steps = buildEditorTourSteps({ startAtEntry })
  return {
    active: true,
    index: 0,
    steps,
    sandboxed,
  }
}

export function currentTourStep(tour, ctx = null) {
  if (!tour?.active) return null
  const base = tour.steps[tour.index] ?? null
  if (!base) return null
  const resolved = typeof base.resolve === 'function' && ctx ? base.resolve(ctx) : null
  return resolved ? { ...base, ...resolved } : base
}

export function advanceEditorTour(tour) {
  if (!tour?.active) return tour
  if (tour.index + 1 >= tour.steps.length) {
    return { ...tour, active: false }
  }
  return { ...tour, index: tour.index + 1 }
}

export function autoAdvanceEditorTour(tour, ctx) {
  if (!tour?.active) return tour
  let idx = tour.index
  while (idx < tour.steps.length) {
    const step = tour.steps[idx]
    if (!step.interactive || !step.isSatisfied(ctx)) break
    idx++
  }
  if (idx === tour.index) return tour
  if (idx >= tour.steps.length) return { ...tour, active: false }
  return { ...tour, index: idx }
}

export function computePopoverPlacement(targetRect, viewport, popoverHeight = 170) {
  const vw = viewport?.width || 390
  const vh = viewport?.height || 844
  const margin = 12
  const width = Math.min(340, Math.max(240, vw - margin * 2))

  if (!targetRect) {
    return {
      top: Math.max(margin, Math.round((vh - popoverHeight) / 2)),
      left: Math.round((vw - width) / 2),
      width,
      placement: 'center',
    }
  }

  const spaceBelow = vh - targetRect.bottom - margin
  const spaceAbove = targetRect.top - margin
  let top
  let placement

  if (spaceBelow >= popoverHeight + 10) {
    top = targetRect.bottom + 10
    placement = 'below'
  } else if (spaceAbove >= popoverHeight + 10) {
    top = targetRect.top - popoverHeight - 10
    placement = 'above'
  } else if (spaceBelow >= spaceAbove) {
    top = Math.max(margin, vh - popoverHeight - margin)
    placement = 'dock-bottom'
  } else {
    top = margin
    placement = 'dock-top'
  }

  const targetCenterX = targetRect.left + targetRect.width / 2
  const left = Math.max(margin, Math.min(vw - width - margin, Math.round(targetCenterX - width / 2)))

  return { top: Math.round(top), left, width, placement }
}
