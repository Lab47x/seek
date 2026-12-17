/** Copy for the API Session-log upload preference. */
export const en = {
  title: 'Upload session log when using the official model API',
  description: 'Turning this on can send earlier pending session logs to DeepSeek. Feedback sharing has a separate setting.',
  saved: 'Preference saved',
  failed: 'Could not save preference',
}

/** Chinese preference copy. */
export const zh: Record<keyof typeof en, string> = {
  title: '在使用官方模型 API 时上传 Session Log',
  description: '开启后可能会向 DeepSeek 发送此前待上传的会话日志。反馈共享由另一项设置控制。',
  saved: '设置已保存',
  failed: '无法保存设置',
}

/** Japanese copy, checked against the English keys. */
export const ja = {
  'title': '公式モデル API 使用時にセッションログをアップロード',
  description: '有効にすると、過去の未送信のセッションログも DeepSeek に送信される場合があります。フィードバックの共有は別の設定です。',
  'saved': '設定を保存しました',
  'failed': '設定を保存できませんでした',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  title: 'Cargar registro de sesión cuando utilice el modelo oficial API',
  description: 'Al activarlo, también se pueden enviar a DeepSeek registros de sesiones anteriores pendientes. Los comentarios se comparten por separado.',
  saved: 'Preferencia guardada',
  failed: 'No se pudo guardar la preferencia',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  title: "Téléchargez le journal de session lors de l'utilisation du modèle officiel API",
  description: 'Cette option peut aussi envoyer à DeepSeek les journaux de sessions antérieures en attente. Le partage des commentaires se règle séparément.',
  saved: 'Préférence enregistrée',
  failed: "Impossible d'enregistrer la préférence",
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  title: 'Laden Sie das Sitzungsprotokoll hoch, wenn Sie das offizielle Modell API verwenden',
  description: 'Nach dem Einschalten können auch ausstehende frühere Sitzungsprotokolle an DeepSeek gesendet werden. Für Feedback gilt eine eigene Einstellung.',
  saved: 'Präferenz gespeichert',
  failed: 'Präferenz konnte nicht gespeichert werden',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  title: 'Загрузить журнал сеансов при использовании официальной модели API',
  description: 'При включении в DeepSeek могут отправиться также ожидающие загрузки журналы прошлых сеансов. Отправка отзывов настраивается отдельно.',
  saved: 'Предпочтение сохранено.',
  failed: 'Не удалось сохранить предпочтения.',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  title: 'Carregar log de sessão ao usar o modelo oficial API',
  description: 'A ativação também pode enviar registros de sessões anteriores pendentes ao DeepSeek. O compartilhamento de comentários é configurado separadamente.',
  saved: 'Preferência salva',
  failed: 'Não foi possível salvar a preferência',
} satisfies Record<keyof typeof en, string>
