'use client'

import { Component, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { drawPage, listOptions, listPages, readMedia, readPage, searchMedia } from './actions'
import { lineAt, pictureAt, spotAt, wordsAt } from './hits'
import { holdWindow } from './hold'
import { handOut, lend } from './lend'
import { markBlocks } from './mark-blocks'
import {
  type AskMessage,
  type Data,
  type FromComposer,
  type OverMessage,
  PAGE,
  type PageMessage,
  type SiteList,
} from './types'
import './compose.css'

/** Only a composer on this computer is told anything. */
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/

/** Composing shows the page at rest: an entrance would replay over each block that moves. */
if (typeof window !== 'undefined' && !new URLSearchParams(window.location.search).has('preview')) {
  const matchMedia = window.matchMedia.bind(window)
  window.matchMedia = (query) =>
    matchMedia(/prefers-reduced-motion:\s*reduce/.test(query) ? 'all' : query)
}

const KEYS = ['altKey', 'code', 'ctrlKey', 'key', 'metaKey', 'shiftKey'] as const

const answer = (message: AskMessage): Promise<unknown> => {
  switch (message.what) {
    case 'pages':
      return listPages()
    case 'page':
      return readPage(message.with)
    case 'media':
      return searchMedia(message.with)
    case 'mediaById':
      return readMedia(message.with)
    case 'options':
      return listOptions(message.with)
  }
}

/** Short: a failed query carries the whole query in its message. */
const reasonOf = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause)).slice(0, 300)

/** The files the composer lent, each as the media document the CMS would have for it. */
const lendFiles = (value: unknown, files: Map<string, object>): unknown => {
  if (Array.isArray(value)) return value.map((item) => lendFiles(item, files))
  if (!value || typeof value !== 'object') return value
  if ('file' in value && typeof value.file === 'string') {
    const file = files.get(value.file)
    return file ? { file } : null
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, lendFiles(item, files)]),
  )
}

/** WebKit's own pinch events, which no type library has. */
type Pinch = UIEvent & { scale: number; clientX: number; clientY: number }

/** Whether something on the page, a carousel or a table, takes this wheel itself. */
const isTaken = ({ deltaX, deltaY, target }: WheelEvent) => {
  const across = Math.abs(deltaX) > Math.abs(deltaY)
  for (let el = target as Element | null; el && el !== document.body; el = el.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(el)
    const room = across ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight
    if (room > 0 && /auto|scroll/.test(across ? overflowX : overflowY)) return true
  }
  return false
}

/** WebKit keeps a wheel in the frame it is over, where other browsers pass it on. */
const isWebKit = typeof window !== 'undefined' && 'GestureEvent' in window

/**
 * Keeps the page whole in a frame as tall as it: at the sizes of one window,
 * and telling the composer its height. The composer scrolls and zooms.
 */
const holdPage = (height: number, send: (message: object) => void) => {
  const html = document.documentElement
  html.setAttribute('data-compose-held', '')
  let said = 0
  const say = () => {
    holdWindow(height)
    const tall = Math.ceil(html.getBoundingClientRect().height)
    if (tall !== said) send({ type: 'size', height: tall })
    said = tall
  }
  // The site's own smooth scrolling would take the wheel, and has nothing to scroll here.
  const onWheel = (event: WheelEvent) => {
    event.stopImmediatePropagation()
    if (!event.ctrlKey && !event.metaKey) {
      if (!isWebKit || isTaken(event)) return
      event.preventDefault()
      send({ type: 'scroll', x: event.deltaX, y: event.deltaY })
      return
    }
    event.preventDefault()
    const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.004))
    send({ type: 'zoom', factor, x: event.clientX, y: event.clientY })
  }
  let last = 1
  const onPinch = (event: Event) => {
    event.preventDefault()
    const { clientX, clientY, scale } = event as Pinch
    if (event.type === 'gesturechange')
      send({ type: 'zoom', factor: scale / last, x: clientX, y: clientY })
    last = event.type === 'gesturechange' ? scale : 1
  }
  const watch = new ResizeObserver(say)
  watch.observe(document.body)
  // A stylesheet that came later is held too.
  const sheets = new MutationObserver(say)
  sheets.observe(document.head, { childList: true })
  document.addEventListener('load', say, true)
  window.addEventListener('wheel', onWheel, { capture: true, passive: false })
  window.addEventListener('gesturestart', onPinch)
  window.addEventListener('gesturechange', onPinch)
  say()
  return () => {
    watch.disconnect()
    sheets.disconnect()
    document.removeEventListener('load', say, true)
    window.removeEventListener('wheel', onWheel, { capture: true })
    window.removeEventListener('gesturestart', onPinch)
    window.removeEventListener('gesturechange', onPinch)
  }
}

/** A component that throws takes its own drawing down, not the canvas: the next one starts afresh. */
class Guard extends Component<{ children: ReactNode; onProblem: (error: string) => void }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(cause: unknown) {
    this.props.onProblem(reasonOf(cause))
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

type Drawn = { node: ReactNode; page: PageMessage }

type Props = { list: SiteList; media: string; preview: boolean }

export function Canvas({ list, media, preview }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const line = useRef<HTMLDivElement>(null)
  const [drawn, setDrawn] = useState<Drawn | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const picked = useRef<string | null>(null)
  const origin = useRef<string | null>(null)
  // Goes up when a drawing failed, so the next one gets a new guard.
  const [failures, setFailures] = useState(0)
  const failed = useRef(false)

  useEffect(() => {
    const files = new Map<string, object>()
    const send = (message: object) => {
      if (origin.current) window.parent.postMessage(message, origin.current)
    }
    let waiting: PageMessage | null = null
    let busy = false
    let letGo: (() => void) | undefined
    // One drawing at a time, always of the newest page: typing never queues up.
    const draw = async () => {
      if (busy) return
      busy = true
      while (waiting) {
        const page: PageMessage = waiting
        waiting = null
        try {
          const data = lendFiles(page.data, files) as Data
          const node = await drawPage(page.collection, page.id, data)
          if (failed.current) setFailures((count) => count + 1)
          failed.current = false
          setDrawn({ node, page })
        } catch (cause) {
          send({ type: 'problem', version: page.version, error: reasonOf(cause) })
        }
      }
      busy = false
    }
    const reply = async (message: AskMessage) => {
      const { ticket } = message
      try {
        send({ type: 'answer', ticket, value: await answer(message) })
      } catch (cause) {
        send({ type: 'answer', ticket, error: reasonOf(cause) })
      }
    }
    const showLine = (box: ReturnType<typeof lineAt>) => {
      if (!line.current) return
      line.current.hidden = !box
      if (box) Object.assign(line.current.style, box)
    }
    const over = ({ into, what, x, y }: OverMessage) => {
      if (!root.current) return
      const spot =
        what === 'block' ? spotAt(root.current, x, y, into) : pictureAt(root.current, x, y)
      showLine(spot && lineAt(root.current, spot))
      send({ type: 'spot', spot })
      // Near an edge the page scrolls on, so a block can go anywhere.
      const room = window.innerHeight / 8
      const by = y < room ? y - room : Math.max(0, y - window.innerHeight + room)
      if (by) window.scrollBy({ behavior: 'instant', top: by / 4 })
    }
    const onMessage = (event: MessageEvent<FromComposer>) => {
      if (event.source !== window.parent || !LOCAL.test(event.origin)) return
      origin.current = event.origin
      const message = event.data
      if (message.type === 'hello') send({ type: 'ready', ...list })
      else if (message.type === 'ask') void reply(message)
      else if (message.type === 'over') over(message)
      else if (message.type === 'out') showLine(null)
      else if (message.type === 'hold') {
        letGo?.()
        letGo = holdPage(message.height, send)
      } else if (message.type === 'select') {
        picked.current = message.id
        setSelected(message.id)
      } else if (message.type === 'file') {
        files.set(message.name, lend(message, media))
      } else if (message.type === 'page') {
        waiting = message
        void draw()
      }
    }
    const onClick = (event: MouseEvent) => {
      if (preview) return
      event.preventDefault()
      event.stopPropagation()
      const target = event.target as Element
      const id = target.closest<HTMLElement>('[data-compose-id]')?.dataset.composeId ?? PAGE
      // The first click picks the block, the next one the words in it.
      const words = id === picked.current ? wordsAt(target) : undefined
      send({ type: 'select', id, words })
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Tab' || (preview && event.key !== 'Escape' && event.key !== 'p')) return
      event.preventDefault()
      event.stopPropagation()
      send({ type: 'key', ...Object.fromEntries(KEYS.map((key) => [key, event[key]])) })
    }
    window.addEventListener('message', onMessage)
    window.addEventListener('click', onClick, true)
    window.addEventListener('keydown', onKey, true)
    const stop = root.current && handOut(root.current)
    return () => {
      stop?.()
      letGo?.()
      window.removeEventListener('message', onMessage)
      window.removeEventListener('click', onClick, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [list, media, preview])

  useLayoutEffect(() => {
    if (!drawn || !root.current || !origin.current || failed.current) return
    const { collection, data, version } = drawn.page
    const marked = markBlocks(root.current, collection, data, list)
    window.parent.postMessage({ type: 'drawn', marked, version }, origin.current)
  }, [drawn, list])

  // `drawn` too: a new drawing has new elements to outline
  useLayoutEffect(() => {
    const hit = selected && root.current?.querySelector(`[data-compose-id="${selected}"]`)
    if (!hit || !drawn) return
    hit.setAttribute('data-compose-on', '')
    return () => hit.removeAttribute('data-compose-on')
  }, [selected, drawn])

  useEffect(() => {
    const hit = selected && root.current?.querySelector(`[data-compose-id="${selected}"]`)
    if (!hit) return
    const { bottom, top } = hit.getBoundingClientRect()
    // A held page has nothing to scroll: the composer shows the block.
    if (document.documentElement.hasAttribute('data-compose-held')) {
      window.parent.postMessage({ type: 'at', bottom, top }, origin.current ?? '/')
      return
    }
    if (bottom < 0 || top > window.innerHeight) hit.scrollIntoView({ block: 'center' })
  }, [selected])

  const onProblem = (error: string) => {
    failed.current = true
    const version = drawn?.page.version ?? 0
    window.parent.postMessage({ type: 'problem', error, version }, origin.current ?? '/')
  }

  return (
    <div data-compose={preview ? 'preview' : 'editing'} ref={root}>
      <Guard key={failures} onProblem={onProblem}>
        {drawn?.node}
      </Guard>
      <div data-compose-line hidden ref={line} />
    </div>
  )
}
