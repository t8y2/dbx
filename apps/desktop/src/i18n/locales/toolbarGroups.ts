const names: Record<string, readonly [string, string, string, string]> = {
  en: ["Data", "Tools", "Group toolbar actions", "Restore toolbar layout"],
  "zh-CN": ["数据", "工具", "按任务分组工具栏", "恢复工具栏布局"],
  "zh-TW": ["資料", "工具", "依工作分組工具列", "還原工具列配置"],
  az: ["Məlumat", "Alətlər", "Alətlər panelini qruplaşdır", "Panel düzülüşünü bərpa et"],
  es: ["Datos", "Herramientas", "Agrupar acciones de la barra", "Restaurar diseño de la barra"],
  fr: ["Données", "Outils", "Grouper les actions de la barre", "Restaurer la barre"],
  id: ["Data", "Alat", "Kelompokkan tindakan bilah alat", "Pulihkan tata letak bilah alat"],
  it: ["Dati", "Strumenti", "Raggruppa azioni della barra", "Ripristina la barra"],
  ja: ["データ", "ツール", "ツールバーを機能別にまとめる", "ツールバーの配置を戻す"],
  ko: ["데이터", "도구", "도구 모음 기능별 그룹화", "도구 모음 배치 복원"],
  pl: ["Dane", "Narzędzia", "Grupuj polecenia paska", "Przywróć układ paska"],
  "pt-BR": ["Dados", "Ferramentas", "Agrupar ações da barra", "Restaurar layout da barra"],
  ru: ["Данные", "Инструменты", "Сгруппировать действия панели", "Восстановить вид панели"],
  th: ["ข้อมูล", "เครื่องมือ", "จัดกลุ่มคำสั่งบนแถบเครื่องมือ", "คืนค่าเค้าโครงแถบเครื่องมือ"],
  tr: ["Veri", "Araçlar", "Araç çubuğunu grupla", "Araç çubuğu düzenini geri yükle"],
};
export function toolbarGroupLabels(locale: string) {
  const [data, tools, group, restore] = names[locale] ?? names.en;
  return { data, tools, group, restore };
}
