/**
 * A recogniser that hears nothing by itself: tests and the safe-mode live probe push phrases
 * into it with `say()`. It never opens a microphone.
 */
import type { Heard } from '../../shared/voice'
import type { ListenHandlers, ListenRequest, ListenSession, VoiceRecogniser } from './recogniser'

export class FakeRecogniser implements VoiceRecogniser {
  /** Set to make check() fail with this reason. */
  unavailable: string | null = null
  /** Every listen request received, oldest first. */
  readonly requests: ListenRequest[] = []
  private current: { req: ListenRequest; h: ListenHandlers } | null = null

  check(): Promise<string | null> {
    return Promise.resolve(this.unavailable)
  }

  listen(req: ListenRequest, h: ListenHandlers): ListenSession {
    this.requests.push(req)
    const mine = { req, h }
    this.current = mine
    return {
      stop: () => {
        if (this.current === mine) {
          this.current = null
          h.onEnd(null)
        }
      }
    }
  }

  get active(): boolean {
    return this.current !== null
  }

  /** Pretend the engine heard `text`. Returns false when nothing is listening (nothing is delivered). */
  say(text: string, confidence: number): boolean {
    const cur = this.current
    if (!cur) return false
    const heard: Heard = { text, confidence }
    cur.h.onHeard(heard)
    if (cur.req.once) {
      this.current = null
      cur.h.onEnd(null)
    }
    return true
  }

  /** Pretend the listening window ran out with nothing said. */
  timeout(): void {
    const cur = this.current
    if (!cur) return
    this.current = null
    cur.h.onEnd(null)
  }

  /** Pretend the engine crashed. */
  crash(message: string): void {
    const cur = this.current
    if (!cur) return
    this.current = null
    cur.h.onEnd(message)
  }
}
