package language

// Dates are the words of a calendar. The web client leaves them to the browser, so its
// locale files do not have them.
type Dates struct {
	Months   [12]string
	Weekdays [7]string // short, Sunday first
	Title    string    // of a month, with {month} and {year}
}

var numberedMonths = [12]string{"1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"}

var dates = map[string]Dates{
	"en": {
		[12]string{"January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"},
		[7]string{"Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"}, "{month} {year}",
	},
	"az": {
		[12]string{"Yanvar", "Fevral", "Mart", "Aprel", "May", "İyun", "İyul", "Avqust", "Sentyabr", "Oktyabr", "Noyabr", "Dekabr"},
		[7]string{"B.", "B.e.", "Ç.a.", "Ç.", "C.a.", "C.", "Ş."}, "{month} {year}",
	},
	"es": {
		[12]string{"Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"},
		[7]string{"Do", "Lu", "Ma", "Mi", "Ju", "Vi", "Sá"}, "{month} {year}",
	},
	"fr": {
		[12]string{"Janvier", "Février", "Mars", "Avril", "Mai", "Juin", "Juillet", "Août", "Septembre", "Octobre", "Novembre", "Décembre"},
		[7]string{"Di", "Lu", "Ma", "Me", "Je", "Ve", "Sa"}, "{month} {year}",
	},
	"id": {
		[12]string{"Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"},
		[7]string{"Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"}, "{month} {year}",
	},
	"it": {
		[12]string{"Gennaio", "Febbraio", "Marzo", "Aprile", "Maggio", "Giugno", "Luglio", "Agosto", "Settembre", "Ottobre", "Novembre", "Dicembre"},
		[7]string{"Do", "Lu", "Ma", "Me", "Gi", "Ve", "Sa"}, "{month} {year}",
	},
	"ja": {numberedMonths, [7]string{"日", "月", "火", "水", "木", "金", "土"}, "{year}年{month}"},
	"ko": {
		[12]string{"1월", "2월", "3월", "4월", "5월", "6월", "7월", "8월", "9월", "10월", "11월", "12월"},
		[7]string{"일", "월", "화", "수", "목", "금", "토"}, "{year}년 {month}",
	},
	"pl": {
		[12]string{"Styczeń", "Luty", "Marzec", "Kwiecień", "Maj", "Czerwiec", "Lipiec", "Sierpień", "Wrzesień", "Październik", "Listopad", "Grudzień"},
		[7]string{"Nd", "Pn", "Wt", "Śr", "Cz", "Pt", "So"}, "{month} {year}",
	},
	"pt-BR": {
		[12]string{"Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"},
		[7]string{"Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"}, "{month} {year}",
	},
	"ru": {
		[12]string{"Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"},
		[7]string{"Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"}, "{month} {year}",
	},
	"th": {
		[12]string{"มกราคม", "กุมภาพันธ์", "มีนาคม", "เมษายน", "พฤษภาคม", "มิถุนายน", "กรกฎาคม", "สิงหาคม", "กันยายน", "ตุลาคม", "พฤศจิกายน", "ธันวาคม"},
		[7]string{"อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."}, "{month} {year}",
	},
	"tr": {
		[12]string{"Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"},
		[7]string{"Pz", "Pt", "Sa", "Ça", "Pe", "Cu", "Ct"}, "{month} {year}",
	},
	"zh-CN": {numberedMonths, [7]string{"日", "一", "二", "三", "四", "五", "六"}, "{year}年{month}"},
	"zh-TW": {numberedMonths, [7]string{"日", "一", "二", "三", "四", "五", "六"}, "{year}年{month}"},
}

// Calendar are the words of a calendar in the language in use.
func Calendar() Dates { return dates[Code()] }
