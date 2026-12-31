import { useMemo, useState } from 'react'
import { ArrowLeft, ArrowRight, Bookmark, Check, Compass, Hand, Library, MousePointerClick, PlayCircle, Settings2 } from 'lucide-react'
import { Modal } from '../routine-controls.jsx'
import { ONBOARDING_EXAMPLES, buildVerifiedExampleDraft, summarizeExampleBoards } from './onboarding-examples.mjs'

const GUIDE_STEPS = [
  {
    id: 'mode',
    short: '选模式',
    title: '1. 选择「我发球」或「我接发」',
    visual: 'mode',
    points: [
      '「我发球」拆解：我的发球 → 对手接发 → 我的第三板。',
      '「我接发」拆解：对手发球 → 我的接发 → 对手第三板 → 我的第四板。',
      '顶部可随时切换两种模式，各自的草稿会分别保留。',
    ],
  },
  {
    id: 'players',
    short: '定装备',
    title: '2. 设置双方持拍手与胶皮',
    visual: 'players',
    points: [
      '点击球台上方的「我方」或「对手」标签，可调整左右手与正反手胶皮。',
      '我方始终在左、对手始终在右，换手会自动镜像正反手区和侧旋方向。',
      '可点「保存为我的默认设置」，新建空白套路时自动套用你的配置。',
    ],
  },
  {
    id: 'serve',
    short: '选发球',
    title: '3. 选择发球手法、旋转与落点',
    visual: 'serve',
    points: [
      '先在面板里依次点选「发球手法」和「旋转」。',
      '选好旋转后，点击球台上高亮提示的半台，即可确定发球落点。',
      '需要微调站位、触球距离或球速时，可展开标题右侧的「发球设置」。',
    ],
  },
  {
    id: 'rally',
    short: '选后续',
    title: '4. 选择后续技术、预览球路与多线路',
    visual: 'rally',
    points: [
      '点底部「轮到对手 / 轮到我方」进入下一板，从推荐列表选技术或点「自选技术」。',
      '到达末板时，点击技术会先预览球路；可在球台点击微调落点，再点「＋加入此线路」。',
      '同一发球支持添加多种接发分支，随时点顶部板次标签回看或修改。',
    ],
  },
  {
    id: 'save',
    short: '存笔记',
    title: '5. 保存套路并在笔记本中查看与编辑',
    visual: 'save',
    points: [
      '线路完成后，点底部「保存套路」命名并分类保存。',
      '点击右上角「套路笔记本」可随时浏览、编辑线路、看球路详情或记录实战。',
      '想先看看成品效果？随时可以打开「示例套路」直接体验和修改。',
    ],
  },
]

function GuideVisual({ kind }) {
  if (kind === 'mode') {
    return (
      <div className="rally-guide-visual is-court" aria-hidden="true">
        <div className="rally-guide-half is-me">
          <strong>我发球</strong>
          <span>一三板衔接</span>
        </div>
        <div className="rally-guide-net"/>
        <div className="rally-guide-half is-opp">
          <strong>我接发</strong>
          <span>二四板衔接</span>
        </div>
      </div>
    )
  }
  if (kind === 'players') {
    return (
      <div className="rally-guide-visual is-chips" aria-hidden="true">
        <div className="rally-guide-chip-row">
          <span className="rally-guide-chip"><Hand size={13}/>我方 · 右手 · 双反</span>
          <span className="rally-guide-chip"><Settings2 size={13}/>对手 · 左手 · 正反/颗粒</span>
        </div>
        <span className="rally-guide-caption">点击球台上方标签即可修改</span>
      </div>
    )
  }
  if (kind === 'serve') {
    return (
      <div className="rally-guide-visual is-court" aria-hidden="true">
        <div className="rally-guide-half is-dim">
          <span>① 选手法</span>
          <span>② 选旋转</span>
        </div>
        <div className="rally-guide-net"/>
        <div className="rally-guide-half is-target">
          <span className="rally-guide-tap"><MousePointerClick size={14}/>点击此处选落点</span>
        </div>
      </div>
    )
  }
  if (kind === 'rally') {
    return (
      <div className="rally-guide-visual is-flow" aria-hidden="true">
        <div className="rally-guide-pills">
          <span className="is-done"><Check size={11}/>我的发球</span>
          <span className="is-done"><Check size={11}/>对手接发</span>
          <span className="is-current">3 我的第三板</span>
        </div>
        <div className="rally-guide-action-bar">
          <span>点技术预览 · 球台微调</span>
          <strong>＋加入此线路</strong>
        </div>
      </div>
    )
  }
  return (
    <div className="rally-guide-visual is-save" aria-hidden="true">
      <div className="rally-guide-save-row">
        <span className="rally-guide-btn-primary"><Bookmark size={13}/>保存套路</span>
        <ArrowRight size={14}/>
        <span className="rally-guide-btn-outline"><Library size={13}/>套路笔记本</span>
      </div>
      <span className="rally-guide-caption">随时回看球路、编辑线路或记录实战</span>
    </div>
  )
}

export function OnboardingGuideModal({ close, onOpenExamples }) {
  const [step, setStep] = useState(0)
  const current = GUIDE_STEPS[step]
  const isFirst = step === 0
  const isLast = step === GUIDE_STEPS.length - 1

  return (
    <Modal title="新手教程" close={close} wide>
      <div className="rally-guide">
        <div className="rally-guide-tabs" role="tablist" aria-label="教程步骤">
          {GUIDE_STEPS.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={idx === step}
              className="rally-guide-tab"
              onClick={() => setStep(idx)}
            >
              <span className="rally-guide-tab-num">{idx + 1}</span>
              <span>{item.short}</span>
            </button>
          ))}
        </div>

        <section className="rally-guide-card" aria-live="polite">
          <GuideVisual kind={current.visual}/>
          <h3>{current.title}</h3>
          <ul className="rally-guide-points">
            {current.points.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </section>

        <div className="rally-guide-footer">
          <button
            type="button"
            className="rally-link-button"
            onClick={() => {
              close()
              onOpenExamples?.()
            }}
          >
            <PlayCircle size={15} aria-hidden="true"/>体验示例套路
          </button>
          <div className="rally-guide-nav">
            {!isFirst && (
              <button type="button" className="rally-button" onClick={() => setStep(s => s - 1)}>
                <ArrowLeft size={14} aria-hidden="true"/>上一步
              </button>
            )}
            {isLast ? (
              <button type="button" className="rally-button primary" onClick={close}>
                开始使用
              </button>
            ) : (
              <button type="button" className="rally-button primary" onClick={() => setStep(s => s + 1)}>
                下一步<ArrowRight size={14} aria-hidden="true"/>
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  )
}

export function ExamplesModal({ draft, close, onLoadExample }) {
  const prepared = useMemo(
    () => ONBOARDING_EXAMPLES.map(example => {
      const built = buildVerifiedExampleDraft(example, draft)
      return {
        example,
        built,
        boards: built ? summarizeExampleBoards(built) : [],
      }
    }),
    [draft],
  )

  const groups = [
    { mode: 'serve', heading: '我发球示例（一三板）' },
    { mode: 'receive', heading: '我接发示例（二四板）' },
  ]

  return (
    <Modal title="示例套路体验" close={close} wide>
      <div className="rally-examples-modal">
        <p className="rally-muted">
          示例在独立体验区打开，不会覆盖你正在编辑的草稿，也不会自动写入套路笔记本。载入后可点击任意一板查看球路或修改体验。
        </p>
        {groups.map(group => (
          <section key={group.mode} className="rally-examples-group">
            <h3>{group.heading}</h3>
            <div className="rally-examples-cards">
              {prepared
                .filter(item => item.example.mode === group.mode)
                .map(({ example, built, boards }) => (
                  <article key={example.id} className="rally-example-card">
                    <div className="rally-example-card-head">
                      <strong>{example.title}</strong>
                      <span>{example.subtitle}</span>
                    </div>
                    {!built && <p>当前器材下暂无完整示例，请调整双方设置。</p>}
                    <ol className="rally-example-boards">
                      {boards.map(board => (
                        <li key={board.index}>
                          <span className="rally-example-board-num">{board.index + 1}</span>
                          <span>{board.title}：{board.summary}</span>
                        </li>
                      ))}
                    </ol>
                    <button
                      type="button"
                      className="rally-button primary"
                      disabled={!built}
                      onClick={() => {
                        onLoadExample(example, built)
                        close()
                      }}
                    >
                      <Compass size={15} aria-hidden="true"/>体验此示例
                    </button>
                  </article>
                ))}
            </div>
          </section>
        ))}
      </div>
    </Modal>
  )
}
