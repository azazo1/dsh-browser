/**
 * 会话级浏览器控制面板 (`conversation.view`).
 *
 * 不复刻 dsh-plugin-chrome 那套实时画面: 本插件驱动的是用户自己的 Chrome, 画面已经在
 * 那个窗口里. 这个 Tab 只做会话独占权的基础控制 —— 看清现在归谁, 把驱动权交给本会话,
 * 或从本会话释放. 点"获取"就是用户本人同意, 因此 Host 侧不再走审批弹窗.
 */

import type { CSSProperties, ReactElement } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { extensionLinkCounts } from '../../../shared/status.js'
import { acquireBrowser, releaseBrowser } from '../api.js'
import { useBrowserStatus } from '../use-browser-status.js'
import type { BrowserTabKey } from './strings.js'

/** 槽位 inject 传入的面. */
export interface BrowserTabProps {
  /** 本 Tab 命名空间的文案函数. */
  t: (key: BrowserTabKey) => string
  /** 当前会话 id, 由会话作用域槽位的 inject 回调提供. */
  sessionId: string
}

/** 样式片段, 语义 token 与设置页同一套. */
const styles = {
  root: { display: 'flex', flexDirection: 'column', gap: 16, padding: 16, height: '100%', overflow: 'auto', boxSizing: 'border-box' } satisfies CSSProperties,
  headline: { display: 'flex', alignItems: 'center', gap: 8, margin: 0, fontSize: 14, fontWeight: 500 } satisfies CSSProperties,
  rows: { display: 'flex', flexDirection: 'column' } satisfies CSSProperties,
  row: {
    display: 'grid',
    gridTemplateColumns: 'minmax(84px, 30%) minmax(0, 1fr)',
    alignItems: 'baseline',
    gap: 8,
    padding: '12px 0',
    borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
    fontSize: 13,
  } satisfies CSSProperties,
  label: { fontWeight: 500 } satisfies CSSProperties,
  value: { color: 'var(--dsw-alias-label-tertiary)', overflowWrap: 'anywhere' } satisfies CSSProperties,
  actions: { display: 'flex', gap: 8, flexWrap: 'wrap' } satisfies CSSProperties,
  hint: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.6 } satisfies CSSProperties,
  error: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-state-error-primary)', lineHeight: 1.6 } satisfies CSSProperties,
} as const

/**
 * 持有状态对应的文案键.
 *
 * @param holderId 当前持有者.
 * @param sessionId 本会话.
 * @returns 文案键.
 */
function holderKey(holderId: string | null, sessionId: string): BrowserTabKey {
  if (holderId === null) return 'holderNone'
  if (holderId === sessionId) return 'holderSelf'
  return 'holderOther'
}

/**
 * 渲染会话浏览器 Tab.
 *
 * @param props 文案函数与会话 id.
 * @returns Tab 元素.
 */
export function BrowserTab(props: BrowserTabProps): ReactElement {
  return <SessionControl key={props.sessionId} {...props} />
}

function SessionControl(props: BrowserTabProps): ReactElement {
  const { sessionId, t } = props
  const { status, error, busy, stale, load, act } = useBrowserStatus()

  const holderId = status?.holderId ?? null
  const holdsHere = holderId === sessionId
  const otherHolds = holderId !== null && holderId !== sessionId
  const linked = status !== null && extensionLinkCounts(status)
  const canAcquire = !stale && status?.ready === true && busy === null

  return (
    <div style={styles.root} aria-busy={busy !== null}>
      {error !== null && <p style={styles.error} role="alert">{error}</p>}
      {status === null && error !== null && <div style={styles.actions}>
        <Button variant="outline" onClick={() => { void load() }}>{t('refresh')}</Button>
      </div>}

      {status === null && error === null && (
        <p style={styles.hint}>{t('loading')}</p>
      )}

      {status !== null && (
        <>
          <div style={{ ...styles.actions, justifyContent: 'space-between' }}>
            <p style={styles.headline} role="status">
              <StateDot state={stale ? 'warning' : holdsHere ? 'done' : 'idle'} />
              <span>{t(holderKey(holderId, sessionId))}</span>
            </p>
            <div style={styles.actions}>
              {holdsHere ? <Button variant="outline" disabled={busy !== null} onClick={() => { void act('release', () => releaseBrowser(sessionId)) }}>
                {t(busy === 'release' ? 'releasing' : 'release')}
              </Button> : <Button variant="primary" disabled={!canAcquire} onClick={() => { void act('acquire', () => acquireBrowser(sessionId)) }}>
                {t(busy === 'acquire' ? 'acquiring' : otherHolds ? 'takeOver' : 'acquire')}
              </Button>}
              <Button variant="outline" disabled={busy !== null} onClick={() => { void load() }}>{t('refresh')}</Button>
            </div>
          </div>

          <div style={styles.rows}>
            <div style={styles.row}>
              <span style={styles.label}>{t('session')}</span>
              <code style={styles.value}>{sessionId}</code>
            </div>
            {otherHolds && (
              <div style={styles.row}>
                <span style={styles.label}>{t('holderOther')}</span>
                <code style={styles.value}>{holderId}</code>
              </div>
            )}
            <div style={styles.row}>
              <span style={styles.label}>{t('profile')}</span>
              <span style={styles.value}>{t(status.launchStandaloneChromeProfile ? 'standalone' : 'daily')}</span>
            </div>
            <div style={styles.row}>
              <span style={styles.label}>{t(linked ? 'connected' : 'disconnected')}</span>
              <span style={styles.value}>{linked ? (status.extensionVersion ?? '') : (status.launchStandaloneChromeProfile && status.launchArgs === null ? t('standalonePending') : '')}</span>
            </div>
            <div style={styles.row}>
              <span style={styles.label}>{t(linked && status.boundTabId !== null ? 'bound' : 'unbound')}</span>
              <span style={styles.value}>{linked && status.boundTabId !== null ? String(status.boundTabId) : ''}</span>
            </div>
          </div>
          {status.nextSteps.map(step => <p style={styles.hint} key={step}>{step}</p>)}
          {!status.ready && status.nextSteps.length === 0 && <p style={styles.hint}>{status.manualSteps[0] ?? t('notReady')}</p>}
        </>
      )}
    </div>
  )
}
