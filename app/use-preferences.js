"use client"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { loadPreferences, normalizePreferenceSnapshot, writePreferences } from "../lib/table-tennis/preferences.mjs"

function storage() {
  try { return window.localStorage } catch { return null }
}
const deviceOnly = async () => new Response(null, { status: 401 })

export function usePreferences(editing, localOnly = false, adapter = null) {
  const send = localOnly ? deviceOnly : fetch
  const [snapshot, setSnapshot] = useState(null), [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(null)
  const sequence = useRef(0), writing = useRef(false)
  const activeAdapterRef = useRef(adapter)
  const source = adapter ?? send
  const [previousSource, setPreviousSource] = useState(() => source)
  if (source !== previousSource) {
    setPreviousSource(() => source)
    setSnapshot(null)
    setConflict(null)
    setError("")
    setBusy(false)
  }

  // Invalidate outstanding reads and writes only once the new source commits.
  useLayoutEffect(() => {
    activeAdapterRef.current = adapter
    return () => {
      sequence.current += 1
      writing.current = false
      activeAdapterRef.current = null
    }
  }, [adapter, source])

  const applySnapshot = useCallback((raw) => {
    const normalized = raw ? (normalizePreferenceSnapshot(raw) ?? raw) : null
    setSnapshot(normalized)
    setConflict(normalized?.conflict ?? null)
  }, [])

  const refresh = useCallback(() => {
    if (writing.current) return
    const token = ++sequence.current
    const request = adapter ? adapter.load() : loadPreferences(send, storage())
    return request.then(current => {
      if (token !== sequence.current || activeAdapterRef.current !== adapter) return
      applySnapshot(current)
      setError("")
    }).catch(e => {
      if (token === sequence.current && activeAdapterRef.current === adapter) setError(e.message)
    })
  }, [adapter, send, applySnapshot])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (typeof adapter?.subscribe !== "function") return undefined
    return adapter.subscribe((nextSnapshot) => {
      if (activeAdapterRef.current !== adapter || writing.current) return
      if (nextSnapshot) {
        sequence.current += 1
        applySnapshot(nextSnapshot)
        setError("")
      } else {
        void refresh()
      }
    })
  }, [adapter, applySnapshot, refresh])

  useEffect(() => {
    const visible = () => { if (!editing && document.visibilityState === "visible") void refresh() }
    document.addEventListener("visibilitychange", visible)
    return () => document.removeEventListener("visibilitychange", visible)
  }, [editing, refresh])

  async function save(base, patchOrGroups) {
    if (!base || writing.current) return null
    const targetAdapter = adapter
    const token = ++sequence.current
    writing.current = true
    setBusy(true)
    setError("")
    try {
      const current = targetAdapter
        ? await targetAdapter.write(base, patchOrGroups)
        : await writePreferences(send, storage(), base, patchOrGroups)
      if (activeAdapterRef.current !== targetAdapter || token !== sequence.current) return null
      applySnapshot(current)
      setError("")
      return current?.conflict ? null : current
    } catch (e) {
      if (token !== sequence.current || activeAdapterRef.current !== targetAdapter) return null
      if (e.current) {
        applySnapshot(e.current)
        if (e.status === 409 && !e.current.conflict) {
          setConflict({
            remote: normalizePreferenceSnapshot(e.current) ?? e.current,
            attempted: patchOrGroups,
            message: e.message,
          })
        }
      }
      if (e.status === 401) {
        setSnapshot(null)
        setConflict(null)
      }
      setError(!targetAdapter && localOnly ? "当前浏览器无法保存设置。" : e.message)
      return null
    } finally {
      if (token === sequence.current) {
        writing.current = false
        setBusy(false)
      }
    }
  }

  async function resolveConflict(strategy) {
    if (writing.current) return null
    const targetAdapter = adapter
    if (typeof targetAdapter?.resolveConflict === "function") {
      const token = ++sequence.current
      writing.current = true
      setBusy(true)
      setError("")
      try {
        const current = await targetAdapter.resolveConflict(strategy)
        if (activeAdapterRef.current !== targetAdapter || token !== sequence.current) return null
        applySnapshot(current)
        setError("")
        return current
      } catch (e) {
        if (token !== sequence.current || activeAdapterRef.current !== targetAdapter) return null
        if (e.current) applySnapshot(e.current)
        setError(e.message)
        return null
      } finally {
        if (token === sequence.current) {
          writing.current = false
          setBusy(false)
        }
      }
    }
    if (strategy === "keep_remote") {
      setConflict(null)
      setError("")
      return snapshot
    }
    if (strategy === "overwrite_remote" && conflict?.attempted && snapshot) {
      return save(snapshot, conflict.attempted)
    }
    return null
  }

  return {
    snapshot,
    loaded: snapshot !== null,
    error,
    busy,
    conflict,
    refresh,
    save,
    resolveConflict,
  }
}
