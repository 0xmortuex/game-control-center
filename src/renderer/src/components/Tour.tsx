/**
 * The getting-started tour: a short, skippable walk through the sidebar. It opens by itself the first
 * time (and again only when a newer tour exists, see src/shared/guide.ts), and any time from the "?"
 * in the title bar or Settings. It is an ordinary dialog (Esc closes it, Tab stays inside it, focus
 * goes back to where it was) and it only highlights sidebar items; it never changes a setting.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { CURRENT_TOUR_VERSION, TOUR_STEPS } from '../../../shared/guide'
import { invoke } from '../api'
import { useT } from '../i18n'
import { useApp } from '../state'
import { Button, Modal } from './ui'

const SHOW_EVENT = 'gcc:show-tour'

/** Open the tour from anywhere (title bar, Settings). */
export function showTour(): void {
  window.dispatchEvent(new Event(SHOW_EVENT))
}

export function TourHost(): ReactNode {
  const { run } = useApp()
  const t = useT()
  const [open, setOpen] = useState(false)
  const [index, setIndex] = useState(0)

  // First launch (or a newer tour than the one last seen). The main process decides.
  useEffect(() => {
    let alive = true
    invoke('guide:get').then(
      (s) => {
        if (alive && s.offerTour) {
          setIndex(0)
          setOpen(true)
        }
      },
      () => undefined // the Settings page shows an unreadable guide.json; the tour just does not open by itself
    )
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    const onShow = (): void => {
      setIndex(0)
      setOpen(true)
    }
    window.addEventListener(SHOW_EVENT, onShow)
    return () => window.removeEventListener(SHOW_EVENT, onShow)
  }, [])

  const step = TOUR_STEPS[index]

  // Highlight the sidebar items this step is about.
  useEffect(() => {
    if (!open || !step) return
    document.body.classList.add('tour-on')
    const items = step.pages.map((p) => document.querySelector<HTMLElement>(`[data-nav="${p}"]`)).filter((e): e is HTMLElement => e !== null)
    items.forEach((e) => e.setAttribute('data-tour', 'on'))
    return () => {
      document.body.classList.remove('tour-on')
      items.forEach((e) => e.removeAttribute('data-tour'))
    }
  }, [open, step])

  // The Modal puts focus on its first button (Skip); the safe, expected default is Next.
  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => document.querySelector<HTMLElement>('.modal .btn.primary')?.focus(), 0)
    return () => clearTimeout(timer)
  }, [open])

  if (!open || !step) return null
  const last = index === TOUR_STEPS.length - 1

  const finish = (): void => {
    setOpen(false)
    // Skipping counts as seen: the same tour is not forced a second time.
    void run(t('assist.tour.rememberRun'), () => invoke('guide:update', { tourSeenVersion: CURRENT_TOUR_VERSION }))
  }

  return (
    <Modal
      title={t(`assist.tour.${step.id}.title`)}
      onClose={finish}
      footer={
        <>
          {!last && (
            <Button variant="ghost" onClick={finish} style={{ marginRight: 'auto' }}>
              {t('assist.tour.skip')}
            </Button>
          )}
          <Button disabled={index === 0} onClick={() => setIndex((i) => Math.max(0, i - 1))}>
            {t('assist.tour.back')}
          </Button>
          <Button variant="primary" onClick={() => (last ? finish() : setIndex((i) => i + 1))}>
            {last ? t('assist.tour.done') : t('assist.tour.next')}
          </Button>
        </>
      }
    >
      <p className="faint small" style={{ margin: '0 0 8px' }}>
        {t('assist.tour.stepOf', { n: index + 1, total: TOUR_STEPS.length })}
      </p>
      <p style={{ margin: 0 }}>{t(`assist.tour.${step.id}.text`)}</p>

    </Modal>
  )
}
