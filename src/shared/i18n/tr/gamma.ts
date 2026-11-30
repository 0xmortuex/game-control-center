/** Turkish texts of the "gamma" area: exactly the keys of ../en/gamma.ts. Style guide and glossary: docs/I18N.md. */
import type { AreaTranslation } from '../types'
import type { gamma as en } from '../en/gamma'

export const gamma = {
  title: 'Gama aydınlatma',
  sub: 'Ekranın gama eğrisini değiştirerek karanlık oyunlarda gölgeleri aydınlatır. Özgün eğriniz önce kaydedilir ve her zaman geri yüklenir: Kapalı seçildiğinde, çıkışta, bir çökmeden sonra ya da bir sonraki başlangıçta.',
  applyFailed: 'Gama uygulanamadı',
  presets: 'Hazır ayarlar',
  'preset.off': 'Kapalı',
  'preset.light': 'Hafif',
  'preset.strong': 'Güçlü',
  'preset.custom': 'Özel',
  'presetDesc.off': 'Normal ekranınız',
  'presetDesc.light': 'Karanlık köşeleri biraz aydınlatır',
  'presetDesc.strong': 'Çok karanlık haritalar için',
  'presetDesc.custom': 'Kendi eğriniz',
  presetCurve: '{name} eğrisi',
  run: 'Gama',
  customCurve: 'Özel eğri',
  customPreview: 'Özel eğri önizlemesi',
  gammaValue: 'Gama {value}',
  gammaHint: "1'in üstü gölgeleri aydınlatır.",
  brightnessValue: 'Parlaklık {value}',
  contrastValue: 'Kontrast {value}',
  saveCurve: 'Eğriyi kaydet',
  curveSaved: 'Özel eğri kaydedildi',
  applyCustom: 'Özel eğriyi uygula',
  saveApply: 'Kaydet ve uygula',
  graphNote:
    "Grafik, Windows'un kabul edeceği eğriyi gösterir: çok güçlü eğriler normal çizginin çevresindeki güvenli bir aralıkla sınırlanır, böylece ekran hiçbir zaman kararmaz.",
  hotkeyCard: 'Kısayol tuşu ve oyunlar',
  toggleHotkey: 'Aç/kapat kısayol tuşu',
  hotkeyLabel: 'Gama kısayol tuşu',
  saveHotkey: 'Kısayol tuşunu kaydet',
  hotkeySwitches: 'Kısayol tuşu, Kapalı ile şu hazır ayar arasında geçiş yapar',
  hotkeyPreset: 'Kısayol tuşu hazır ayarı',
  perGameNote:
    'Oyuna özel hazır ayarlar Oyunlar sayfasında belirlenir; oyun başlayınca açılır, oyundan çıkınca kapanır. Yalnızca ana ekran değiştirilir. Gece ışığı, HDR ya da bazı sürücüler gama değişikliklerini engelleyebilir; bu durumda uygulama tahmin yürütmek yerine hatayı gösterir.',
  'journal.changed': 'Ekran renkleri değiştirildi ({preset})',
  'journal.putBack': 'Bir sonraki başlangıçta geri yüklendi.'
} satisfies AreaTranslation<typeof en>
