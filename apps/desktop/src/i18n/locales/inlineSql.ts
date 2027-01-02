const messages: Record<string, string> = {
  "zh-CN": "AI 行内补全会将光标附近的 SQL 和表、字段名称发送给当前 AI 服务，可能产生费用。Esc 取消。",
  "zh-TW": "AI 行內補全會將游標附近的 SQL 和資料表、欄位名稱傳送給目前的 AI 服務，可能產生費用。Esc 取消。",
  en: "Inline AI completion sends nearby SQL and table and column names to the selected provider. Charges may apply. Esc dismisses suggestions.",
  ja: "AI インライン補完では周囲の SQL とテーブル名、列名が選択中の AI に送信されます。料金が発生する場合があります。Esc で閉じます。",
  ko: "AI 인라인 완성은 주변 SQL 및 테이블과 열 이름을 선택한 서비스로 전송합니다. 비용이 발생할 수 있습니다. Esc로 닫습니다.",
  fr: "La complétion IA envoie le SQL voisin et les noms de tables et de colonnes au fournisseur choisi. Des frais peuvent s’appliquer. Échap pour ignorer.",
  es: "El autocompletado IA envía SQL cercano y nombres de tablas y columnas al proveedor seleccionado. Puede generar cargos. Esc para descartar.",
  it: "Il completamento IA invia SQL circostante e nomi di tabelle e colonne al provider scelto. Potrebbero esserci costi. Esc per ignorare.",
  "pt-BR": "A conclusão por IA envia o SQL próximo e nomes de tabelas e colunas ao provedor selecionado. Pode haver cobranças. Esc dispensa a sugestão.",
  ru: "ИИ-дополнение отправляет фрагменты SQL и имена таблиц и столбцов выбранному провайдеру. Возможна оплата. Esc отменяет подсказку.",
  id: "Pelengkapan AI mengirim SQL di sekitar kursor serta nama tabel dan kolom ke penyedia terpilih. Biaya dapat berlaku. Esc untuk menutup.",
  tr: "Yapay zeka tamamlaması yakındaki SQL ile tablo ve sütun adlarını seçili sağlayıcıya gönderir. Ücret alınabilir. Esc ile kapatın.",
  pl: "Uzupełnianie AI wysyła fragment SQL oraz nazwy tabel i kolumn do wybranego dostawcy. Mogą obowiązywać opłaty. Esc odrzuca podpowiedź.",
  az: "Sətirdaxili AI tamamlama yaxın SQL hissəsini, cədvəl və sütun adlarını seçilmiş xidmətə göndərir. Ödəniş tutula bilər. Esc ilə bağlayın.",
  th: "การเติมคำด้วย AI จะส่ง SQL ใกล้เคอร์เซอร์และชื่อตารางและคอลัมน์ไปยังผู้ให้บริการที่เลือก อาจมีค่าใช้จ่าย กด Esc เพื่อปิด",
};
export function inlineSqlNotice(locale: string) {
  return messages[locale] ?? messages.en;
}
