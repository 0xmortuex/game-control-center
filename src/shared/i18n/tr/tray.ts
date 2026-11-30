/** Turkish texts of the "tray" area: exactly the keys of ../en/tray.ts. Style guide and glossary: docs/I18N.md. */
import type { AreaTranslation } from '../types'
import type { tray as en } from '../en/tray'

export const tray = {
  open: '{app} uygulamasını aç',
  'bypass.running': 'Bypass: {name} (PID {pid})',
  'bypass.runningName': 'çalışıyor',
  'bypass.external': 'Bypass: uygulama dışında çalışıyor (PID {pids})',
  'bypass.starting': 'Bypass: başlatılıyor',
  'bypass.stopping': 'Bypass: durduruluyor',
  'bypass.error': 'Bypass: hata (uygulamayı açın)',
  'bypass.stopped': 'Bypass: kapalı',
  startProfile: '{name} profilini başlat',
  stopBypass: 'Bypass\'ı durdur',
  overlay: 'Oyun içi gösterge',
  crosshair: 'Nişangah',
  gamma: 'Gama aydınlatma',
  restoreBoost: 'Hızlandırmayı şimdi geri al',
  audio: 'Ses: mikrofon ve sesler',
  soundHotkeys: 'Ses kısayol tuşları',
  stopSounds: 'Tüm sesleri durdur',
  quit: 'Çıkış (her şeyi eski haline getirir)'
} satisfies AreaTranslation<typeof en>
