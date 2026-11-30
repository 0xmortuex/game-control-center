import { Fragment, type ReactNode } from 'react'

/**
 * A translated sentence with elements inside it (a bold word, a device name in mono, a button).
 * Call t() with each such placeholder set to itself (`{ device: '{device}' }`), then hand the text and the
 * elements here: every `{name}` in `nodes` is replaced by its element, so the sentence stays whole and
 * its word order is the translation's.
 */
export function rich(text: string, nodes: Readonly<Record<string, ReactNode>>): ReactNode {
  const parts = text.split(/(\{[A-Za-z0-9_]+\})/)
  return parts.map((part, i) => {
    const m = /^\{([A-Za-z0-9_]+)\}$/.exec(part)
    const name = m?.[1]
    if (name !== undefined && name in nodes) return <Fragment key={i}>{nodes[name]}</Fragment>
    return <Fragment key={i}>{part}</Fragment>
  })
}

/** The placeholders to pass to t() so they come back untouched for rich(). */
export function keep<N extends string>(...names: N[]): Record<N, string> {
  return Object.fromEntries(names.map((n) => [n, `{${n}}`])) as Record<N, string>
}
