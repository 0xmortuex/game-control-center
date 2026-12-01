/** Turkish texts of the "errors" area: exactly the keys of ../en/errors.ts. Style guide and glossary: docs/I18N.md. */
import type { AreaTranslation } from '../types'
import type { errors as en } from '../en/errors'

export const errors = {
  valueRejected: 'Bu değer kabul edilmedi.',
  valueRejectedField: 'Bu değer kabul edilmedi ({field}: {problem}).',
  valueRejectedProblem: 'Bu değer kabul edilmedi ({problem}).',
  failed: '"{subject}" işlemi başarısız oldu.',
  failedNoLabel: 'Bu işlem başarısız oldu.',
  genericTodo: 'Yeniden deneyin. Sorun devam ederse Doktor sayfasını açın.',
  'rule.micSystems.what':
    'Mikrofonunuz ile sesinizin gönderildiği cihaz farklı Windows ses sistemlerinde olduğu için mikrofon motoru ikisini birlikte açamıyor.',
  'rule.micSystems.todo': 'Ses sayfasında, "Sesinizin gönderileceği yer" altında adı mikrofonunuzla aynı [...] etiketiyle başlayan bir cihaz seçin.',
  'rule.processList.what': 'Uygulama bir süre çalışan programların listesini okuyamadı.',
  'rule.processList.todo': "Kendiliğinden denemeye devam ediyor. Bu sık sık olursa ağır programları kapatın veya Doktor'u çalıştırın.",
  'rule.protected.what': 'Windows bu programın değiştirilmesine izin vermiyor; program büyük olasılıkla bir hile önleyici tarafından korunuyor.',
  'rule.protected.todo': 'Uygulamada bir sorun yok. Bu oyun için o ayarı kapalı bırakın.',
  'rule.signature.what': 'FPS aracının imza denetimi çalıştırılamadı.',
  'rule.signature.todo': 'Ayrıntılar için Doktor sayfasını açın; araç yine de parmak iziyle denetlendi.',
  'rule.access.what': 'Windows buna izin vermedi.',
  'rule.access.todo': "Ayarlar'da yönetici yardımcısını kurun, sonra yeniden deneyin.",
  'rule.missing.what': 'Uygulamanın ihtiyaç duyduğu bir dosya veya klasör eksik.',
  'rule.missing.todo': 'Klasörün hâlâ yerinde olduğunu denetleyin, sonra yeniden deneyin.',
  'rule.helper.what': 'Yönetici yardımcısı bağlı değil.',
  'rule.helper.todo': "Ayarlar'ı açın ve yönetici yardımcısını kurun.",
  'rule.timeout.what': 'İşlem çok uzun sürdü ve durduruldu.',
  'rule.timeout.todo': "Yeniden deneyin. Sorun devam ederse Doktor'u çalıştırın.",
  'rule.network.what': 'Uygulama ağa ulaşamadı.',
  'rule.network.todo': 'Bağlantınızı denetleyin, sonra yeniden deneyin.',
  'rule.busy.what': 'Bu dosyayı başka bir program kullanıyor.',
  'rule.busy.todo': 'Diğer programı kapatın, sonra yeniden deneyin.'
} satisfies AreaTranslation<typeof en>
