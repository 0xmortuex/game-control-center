/** Turkish texts of the "common" area: exactly the keys of ../en/common.ts. Style guide and glossary: docs/I18N.md. */
import type { AreaTranslation } from '../types'
import type { common as en } from '../en/common'

export const common = {
  working: 'İşleniyor',
  loading: 'Yükleniyor',
  details: 'Ayrıntılar',
  dismiss: 'Kapat',
  save: 'Kaydet',
  disabledInSafeMode: 'Güvenli modda devre dışı.',
  hotkeyAria: '{label}: {keys}. Enter\'a, ardından yeni tuş bileşimine basın.',
  hotkeyRecording: 'Ctrl, Alt veya Shift ile bir tuş bileşimine basın... (Esc iptal eder)',
  loadFailed: 'Uygulama durumu yüklenemedi',
  'bypass.running': 'Çalışıyor',
  'bypass.external': 'Uygulama dışında çalışıyor',
  'bypass.starting': 'Başlatılıyor',
  'bypass.stopping': 'Durduruluyor',
  'bypass.error': 'Hata',
  'bypass.stopped': 'Kapalı',
  'helper.safeMode': 'Güvenli mod',
  'helper.notInstalled': 'Kurulmadı',
  'helper.installed': 'Hazır (çalışmıyor)',
  'helper.starting': 'Başlatılıyor',
  'helper.connected': 'Bağlı',
  'helper.error': 'Hata'
} satisfies AreaTranslation<typeof en>
