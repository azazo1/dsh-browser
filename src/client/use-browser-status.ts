import { useCallback, useEffect, useRef, useState } from 'react'
import type { StatusPayload } from '../../shared/status.js'
import { fetchStatus } from './api.js'

type Action = 'install' | 'uninstall' | 'acquire' | 'release' | 'pair'

/** 一个面板只读一次, 写入时取消先前的读取. 后台刷新不能清除操作错误. */
export function useBrowserStatus() {
  const [status, setStatus] = useState<StatusPayload | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [writeError, setWriteError] = useState<string | null>(null)
  const [busy, setBusy] = useState<Action | null>(null)
  const reading = useRef<AbortController | null>(null)
  const writing = useRef<symbol | null>(null)

  const load = useCallback(async (background = false) => {
    if (writing.current !== null || reading.current !== null) return
    if (!background) setWriteError(null)
    const reader = new AbortController()
    reading.current = reader
    try {
      const next = await fetchStatus(reader.signal)
      if (reader.signal.aborted) return
      setStatus(next)
      setReadError(null)
    } catch (error) {
      if (!reader.signal.aborted) setReadError(error instanceof Error ? error.message : String(error))
    } finally {
      if (reading.current === reader) reading.current = null
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = setInterval(() => { void load(true) }, 3000)
    return () => {
      clearInterval(timer)
      reading.current?.abort()
      reading.current = null
      writing.current = null
    }
  }, [load])

  const act = useCallback(async (kind: Action, update: () => Promise<StatusPayload>): Promise<boolean> => {
    if (writing.current !== null) return false
    reading.current?.abort()
    reading.current = null
    const id = Symbol(kind)
    writing.current = id
    setBusy(kind)
    setWriteError(null)
    try {
      const next = await update()
      if (writing.current !== id) return false
      setStatus(next)
      setReadError(null)
      return true
    } catch (error) {
      if (writing.current === id) setWriteError(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      if (writing.current === id) {
        writing.current = null
        setBusy(null)
      }
    }
  }, [])

  return { status, error: writeError ?? readError, stale: readError !== null, busy, act, load }
}
