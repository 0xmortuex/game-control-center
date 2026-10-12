// WCAG contrast of the main text/background pairs in styles.css.
// Panels are translucent, so they are blended over the page background first.
// Run: node scripts/check-contrast.mjs   (exits 1 if any pair is below 4.5:1)

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))
const blend = (fg, a, bg) => fg.map((c, i) => Math.round(c * a + bg[i] * (1 - a)))
const lum = (rgb) => {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const ratio = (a, b) => {
  const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (l1 + 0.05) / (l2 + 0.05)
}

const themes = {
  dark: {
    bg: hex('#0a0c12'),
    panel: blend([23, 27, 39], 0.72, hex('#0a0c12')),
    raised: blend([36, 41, 58], 0.78, blend([23, 27, 39], 0.72, hex('#0a0c12'))),
    text: hex('#eef0f6'),
    muted: hex('#a3abbf'),
    faint: hex('#8b93a8'),
    accent: hex('#a99dff'),
    ok: hex('#4ade80'),
    warn: hex('#fbbf24'),
    danger: hex('#fb7185'),
    primaryBg: hex('#5847e6'),
    dangerBg: hex('#c42347'),
    solid: hex('#161a25'),
    accentSoft: [124, 108, 255],
    softAlpha: { ok: 0.14, warn: 0.14, danger: 0.14, accent: 0.16 }
  },
  light: {
    bg: hex('#eef1f7'),
    panel: blend([255, 255, 255], 0.72, hex('#eef1f7')),
    raised: blend([255, 255, 255], 0.92, blend([255, 255, 255], 0.72, hex('#eef1f7'))),
    text: hex('#141826'),
    muted: hex('#48506a'),
    faint: hex('#5a627a'),
    accent: hex('#4c3bd6'),
    ok: hex('#166534'),
    warn: hex('#92400e'),
    danger: hex('#be123c'),
    primaryBg: hex('#4c3bd6'),
    dangerBg: hex('#be123c'),
    solid: hex('#ffffff'),
    accentSoft: [76, 59, 214],
    softAlpha: { ok: 0.1, warn: 0.12, danger: 0.1, accent: 0.1 }
  }
}

// The input surface (--input) blended over the panel it sits on.
themes.dark.inputOnPanel = blend([8, 10, 16], 0.6, themes.dark.panel)
themes.light.inputOnPanel = blend([255, 255, 255], 0.9, themes.light.panel)

let failed = false
for (const [name, t] of Object.entries(themes)) {
  const pairs = [
    ['text on panel', t.text, t.panel],
    ['muted on panel', t.muted, t.panel],
    ['faint on panel', t.faint, t.panel],
    ['muted on raised', t.muted, t.raised],
    ['accent on panel', t.accent, t.panel],
    ['ok on panel', t.ok, t.panel],
    ['warn on panel', t.warn, t.panel],
    ['danger on panel', t.danger, t.panel],
    ['white on primary button', [255, 255, 255], t.primaryBg],
    ['white on danger button', [255, 255, 255], t.dangerBg],
    ['muted on page', t.muted, t.bg],
    // badges and notices: coloured text on its own tint over a panel
    ['ok badge', t.ok, blend(t.ok, t.softAlpha.ok, t.panel)],
    ['warn badge', t.warn, blend(t.warn, t.softAlpha.warn, t.panel)],
    ['danger badge', t.danger, blend(t.danger, t.softAlpha.danger, t.panel)],
    ['accent badge', t.accent, blend(t.accentSoft, t.softAlpha.accent, t.panel)],
    ['text on warn notice', t.text, blend(t.warn, t.softAlpha.warn, t.panel)],
    // game library: cards and boxes sit on the raised surface, the action bar on the solid one
    ['library card title', t.text, t.raised],
    ['library card meta (muted)', t.muted, t.raised],
    ['library hint (faint)', t.faint, t.raised],
    ['library source link (accent)', t.accent, t.raised],
    ['library link on action bar', t.accent, t.solid],
    ['library text on action bar', t.text, t.solid],
    ['library muted on action bar', t.muted, t.solid],
    ['library selected genre chip', [255, 255, 255], t.primaryBg],
    ['ok badge on card', t.ok, blend(t.ok, t.softAlpha.ok, t.raised)],
    ['warn badge on card', t.warn, blend(t.warn, t.softAlpha.warn, t.raised)],
    ['danger badge on card', t.danger, blend(t.danger, t.softAlpha.danger, t.raised)],
    ['accent badge on card', t.accent, blend(t.accentSoft, t.softAlpha.accent, t.raised)],
    ['text on warn notice over card', t.text, blend(t.warn, t.softAlpha.warn, t.raised)],
    // crosshair page: command block and value lists sit on the input surface, notes on the raised one
    ['crosshair code text on input', t.text, t.inputOnPanel],
    ['crosshair value label (muted) on input', t.muted, t.inputOnPanel],
    ['crosshair hint (faint) on panel', t.faint, t.panel],
    ['crosshair "Default" badge on card', t.accent, blend(t.accentSoft, t.softAlpha.accent, t.raised)],
    ['crosshair error text on panel', t.danger, t.panel],
    ['crosshair note text on raised', t.text, t.raised],
    ['crosshair note text (muted) on raised', t.muted, t.raised]
  ]
  for (const [label, fg, bg] of pairs) {
    const r = ratio(fg, bg)
    const ok = r >= 4.5
    if (!ok) failed = true
    console.log(`${name.padEnd(5)} ${label.padEnd(26)} ${r.toFixed(2)}:1 ${ok ? 'ok' : 'FAIL'}`)
  }
  // Non-text parts of the crosshair page (WCAG 1.4.11 asks 3:1): a switched-on pixel against an empty one.
  const nonText = [['crosshair pixel grid: cell on vs off', t.primaryBg, t.inputOnPanel]]
  for (const [label, fg, bg] of nonText) {
    const r = ratio(fg, bg)
    const ok = r >= 3
    if (!ok) failed = true
    console.log(`${name.padEnd(5)} ${label.padEnd(26)} ${r.toFixed(2)}:1 ${ok ? 'ok (3:1)' : 'FAIL (3:1)'}`)
  }
}
process.exit(failed ? 1 : 0)
