/**
 * The composer frames the page as tall as all of it. What the page sizes by its
 * window's height (`100vh`) is held at one window here, or it would grow with
 * the frame.
 */
const UNIT = /(^|[\s(,:+*/])([+-]?(?:\d+\.?\d*|\.\d+))[sld]?(vh|vb|vmin|vmax)\b/gi

const heldAt = (css: string, height: number) =>
  css.replace(UNIT, (_, before: string, n: string, unit: string) => {
    const one = height / 100
    const side = { vmin: 'min', vmax: 'max' }[unit.toLowerCase()]
    if (!side) return `${before}${Number((Number(n) * one).toFixed(3))}px`
    return `${before}calc(${n} * ${side}(1vw, ${one}px))`
  })

/** What a style, or one property of it, said before it was held, and says now. */
type Held = { height: number; now: string; was: string }

const rules = new Map<CSSStyleDeclaration, Held>()
const inline = new Map<CSSStyleDeclaration, Map<string, Held>>()

/** What to write at this height, or null when it stands: what was written over since counts anew. */
const next = (value: string, before: Held | undefined, height: number) => {
  const same = before?.now === value
  if (same && before.height === height) return null
  const was = same ? before.was : value
  const now = heldAt(was, height)
  return now === was ? null : { now, was }
}

const holdStyle = (style: CSSStyleDeclaration, height: number) => {
  const to = next(style.cssText, rules.get(style), height)
  if (!to) return
  style.cssText = to.now
  // As the browser writes it, to tell later whether it is still what was set here.
  rules.set(style, { height, now: style.cssText, was: to.was })
}

/** Property by property: React writes an element's own style that way. */
const holdInline = (style: CSSStyleDeclaration, height: number) => {
  const held = inline.get(style) ?? new Map<string, Held>()
  for (const name of [...style]) {
    const to = next(style.getPropertyValue(name), held.get(name), height)
    if (!to) continue
    style.setProperty(name, to.now, style.getPropertyPriority(name))
    held.set(name, { height, now: style.getPropertyValue(name), was: to.was })
  }
  if (held.size) inline.set(style, held)
}

const holdRules = (list: CSSRuleList, height: number) => {
  for (const rule of list) {
    if (rule instanceof CSSImportRule) {
      if (rule.styleSheet) holdRules(rule.styleSheet.cssRules, height)
      continue
    }
    const { cssRules, style } = rule as CSSStyleRule
    if (style) holdStyle(style, height)
    if (cssRules) holdRules(cssRules, height)
  }
}

/** Holds every style there is now. Called again for what came since. */
export const holdWindow = (height: number) => {
  for (const sheet of document.styleSheets) {
    try {
      holdRules(sheet.cssRules, height)
    } catch {
      // Another origin's sheet: a script cannot read it.
    }
  }
  for (const style of inline.keys()) holdInline(style, height)
  const own = '[style*="vh"], [style*="vb"], [style*="vm"]'
  for (const { style } of document.querySelectorAll<HTMLElement>(own)) holdInline(style, height)
}
