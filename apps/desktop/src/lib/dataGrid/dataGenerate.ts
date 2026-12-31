import { BACKSLASH_ESCAPE_STRING_DIALECTS } from "@/lib/sql/sqlStatementRanges";
import type { DatabaseType } from "@/types/database";
import { qualifiedTableName, quoteTableIdentifier } from "@/lib/table/tableSelectSql";
import { generateTimeInRange } from "@/lib/dataGrid/generatorTimeRange";
import { generateRegexValue } from "@/lib/dataGrid/regexGenerate";

export interface GeneratorNode {
  key: string;
  label: string;
  children?: GeneratorNode[];
}

export const GeneratorHierarchy: GeneratorNode[] = [
  {
    key: "general",
    label: "通用",
    children: [
      { key: "number", label: "数字" },
      { key: "datetime", label: "日期时间" },
      { key: "date", label: "日期" },
      { key: "time", label: "时间" },
      { key: "sequence", label: "序列" },
      { key: "enum", label: "枚举" },
      { key: "bitmask", label: "位串" },
      { key: "text", label: "文本" },
      { key: "image", label: "图像或二进制" },
      { key: "foreign_key", label: "外键" },
      { key: "uuid", label: "UUID" },
      { key: "regex", label: "正则表达式" },
    ],
  },
  {
    key: "personal",
    label: "个人",
    children: [
      { key: "full_name", label: "姓名" },
      { key: "gender", label: "性别" },
      { key: "title", label: "称谓" },
      { key: "marital_status", label: "婚姻状况" },
      { key: "phone", label: "电话号码" },
      { key: "email", label: "电子邮箱" },
      { key: "id_number", label: "证件号" },
      { key: "job_title", label: "职位名称" },
      { key: "social_id", label: "社交网络ID" },
    ],
  },
  {
    key: "payment",
    label: "支付",
    children: [
      { key: "payment_method", label: "支付方式" },
      { key: "credit_card_type", label: "信用卡类型" },
      { key: "credit_card_number", label: "信用卡卡号" },
      { key: "credit_card_date", label: "信用卡日期" },
    ],
  },
  {
    key: "business",
    label: "商业",
    children: [
      { key: "company_name", label: "公司名称" },
      { key: "department", label: "部门" },
      { key: "industry", label: "行业" },
    ],
  },
  {
    key: "location",
    label: "位置",
    children: [
      { key: "address", label: "地址" },
      { key: "city", label: "城市" },
      { key: "region", label: "地区" },
    ],
  },
  {
    key: "product",
    label: "产品",
    children: [
      { key: "product_name", label: "产品名称" },
      { key: "product_category", label: "产品类别" },
      { key: "color", label: "颜色" },
      { key: "size", label: "尺寸" },
      { key: "weight_unit", label: "重量单位" },
      { key: "barcode", label: "条码" },
      { key: "sku", label: "SKU" },
    ],
  },
  {
    key: "computer",
    label: "电脑",
    children: [
      { key: "ip_address", label: "IP地址" },
      { key: "mac_address", label: "MAC地址" },
      { key: "file_path", label: "文件路径" },
      { key: "file_name", label: "文件名称" },
      { key: "file_extension", label: "文件扩展名" },
      { key: "url", label: "网址" },
      { key: "hostname", label: "主机名" },
    ],
  },
];

export interface GeneratorParams {
  // number / decimal
  numberType?: "integer" | "decimal";
  decimalPlaces?: number;
  // range
  start?: string;
  end?: string;
  min?: number | string;
  max?: number | string;
  // text
  minLength?: number;
  maxLength?: number;
  textFormat?: "lorem" | "alphanumeric" | "hex" | "bcrypt" | "version" | "language" | "currency" | "slug" | "tag_list" | "level" | "channel";
  // date/time
  allDay?: boolean;
  startTime?: string;
  endTime?: string;
  weekdayMode?: "all" | "weekday" | "custom";
  weekdays?: number[];
  // sequence
  startValue?: number | string;
  increment?: number | string;
  sequenceMin?: number | string;
  sequenceMax?: number | string;
  sequenceCycle?: boolean;
  // enum
  values?: string;
  // bit string
  bitWidth?: number;
  bitVarying?: boolean;
  // regex
  pattern?: string;
  rawPattern?: boolean;
  // uuid
  uuidHyphens?: boolean;
  // name
  nameFormat?: "full" | "last" | "first";
  languages?: string[];
  // phone
  phoneFormat?: "domestic" | "international";
  phoneSeparator?: boolean;
  phoneRegions?: string[];
  // email
  emailDomains?: string;
  // image
  imageMode?: "generate" | "folder";
  imageWidth?: number;
  imageHeight?: number;
  imageFormat?: "JPEG" | "PNG";
  folderPath?: string;
  fileExtensions?: string;
  // foreign key
  fkSchema?: string;
  fkTable?: string;
  fkField?: string;
  fkMode?: "random" | "unique" | "repeat";
  fkRepeatMin?: number;
  fkRepeatMax?: number;
  // credit card / payment
  cardTypes?: string[];
  ccDateFormat?: string;
  ccYearOffsetMin?: number;
  ccYearOffsetMax?: number;
  // address / location
  addressType?: string;
  regions?: string[];
  // region / country
  regionFormat?: string;
  regionLang?: string;
  // id numbers
  idTypes?: string[];
  idCustomPattern?: string;
  textTransform?: string;
  // product
  productKeywords?: string;
  // barcode / sku
  barcodeTypes?: string[];
  // ip
  ipType?: string;
  // mac / file / url
  pathTypes?: string[];
  includeFileName?: boolean;
  includeExtension?: boolean;
  extensionCategory?: string;
  urlSubdomains?: string;
  urlTlds?: string;
  // common options
  includeDefault?: boolean;
  defaultPercent?: number;
  includeNull?: boolean;
  nullPercent?: number;
  unique?: boolean;
  disableLinks?: boolean;
}

export interface GeneratedSqlExpression {
  __dbxGeneratedSqlExpression: true;
  sql: string;
  display: string;
}

export interface ColumnGenerateConfig extends ColumnAttrs {
  columnName: string;
  rowCount: number;
  generatorKey?: string;
  generatorLabel?: string;
  generatorCategory?: string;
  generatorCategoryLabel?: string;
  generatorParams?: GeneratorParams;
  isTag?: boolean;
}

export interface TableGenerateConfig {
  tableName: string;
  tableType?: string;
  schema: string;
  database: string;
  rowCount: number;
  columns: ColumnGenerateConfig[];
}

const firstNames = ["James", "Mary", "John", "Patricia", "Robert", "Jennifer", "Michael", "Linda", "David", "Elizabeth", "William", "Barbara", "Richard", "Susan", "Joseph", "Jessica", "Thomas", "Sarah", "Christopher", "Karen"];
const lastNames = ["Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis", "Rodriguez", "Martinez", "Hernandez", "Lopez", "Gonzalez", "Wilson", "Anderson", "Thomas", "Taylor", "Moore", "Jackson", "Martin"];
const domains = ["gmail.com", "yahoo.com", "outlook.com", "example.com", "test.org"];

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}
export function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
function randDigit(): number {
  return Math.floor(Math.random() * 10);
}
export function randDecimal(min: number, max: number, decimals: number): number {
  return parseFloat((Math.random() * (max - min) + min).toFixed(decimals));
}

export function isGeneratedSqlExpression(value: unknown): value is GeneratedSqlExpression {
  return !!value && typeof value === "object" && (value as GeneratedSqlExpression).__dbxGeneratedSqlExpression === true;
}

function generatedSqlExpression(sql: string, display = sql): GeneratedSqlExpression {
  return { __dbxGeneratedSqlExpression: true, sql, display };
}

function trimColumnDefault(defaultValue: string | null | undefined): string | null {
  const value = defaultValue?.trim();
  if (!value || value.toLowerCase() === "null") return null;
  return value;
}

function isWrappedByOuterParens(value: string): boolean {
  if (!value.startsWith("(") || !value.endsWith(")")) return false;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === quote) {
        if (quote === "'" && value[i + 1] === "'") {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth === 0 && i < value.length - 1) return false;
  }
  return depth === 0;
}

function stripOuterParens(value: string): string {
  let current = value.trim();
  while (isWrappedByOuterParens(current)) {
    current = current.slice(1, -1).trim();
  }
  return current;
}

function parseSqlStringLiteral(value: string): string | null {
  const text = stripOuterParens(value);
  let start = 0;
  if ((text[0] === "N" || text[0] === "n" || text[0] === "E" || text[0] === "e") && text[1] === "'") {
    start = 1;
  }
  if (text[start] !== "'") return null;

  let result = "";
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "'") {
      result += ch;
      continue;
    }
    if (text[i + 1] === "'") {
      result += "'";
      i++;
      continue;
    }
    const tail = text.slice(i + 1).trim();
    if (!tail || /^::[\w."[\]\s]+$/.test(tail)) return result;
    return null;
  }
  return null;
}

function isStringLikeType(dataType: string): boolean {
  const type = dataType.toLowerCase();
  return type.includes("char") || type.includes("text") || type.includes("clob") || type.includes("enum") || type.includes("set") || type.includes("uuid") || type.includes("guid") || type.includes("json") || type.includes("xml");
}

function isTemporalType(dataType: string): boolean {
  const type = dataType.toLowerCase();
  return type.includes("date") || type.includes("time") || type.includes("timestamp");
}

function looksLikeSqlDefaultExpression(value: string): boolean {
  const text = stripOuterParens(value);
  const lower = text.toLowerCase();
  if (/^(current_timestamp|current_date|current_time|localtimestamp|localtime|sysdate|systimestamp)(\(\))?$/i.test(text)) {
    return true;
  }
  if (/\b(nextval|now|uuid|random|rand|gen_random_uuid|uuid_generate_v4)\s*\(/i.test(text)) {
    return true;
  }
  if (/^[a-z_][\w$]*(?:\.[a-z_][\w$]*)?\s*\(/i.test(text)) {
    return true;
  }
  return lower.includes("::") || /\b(case|select)\b/i.test(text);
}

function generatedDefaultValue(defaultValue: string | null | undefined, dataType: string): unknown | undefined {
  const trimmed = trimColumnDefault(defaultValue);
  if (!trimmed) return undefined;

  const value = stripOuterParens(trimmed);
  const quoted = parseSqlStringLiteral(value);
  if (quoted !== null) return quoted;

  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";

  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
    return Number(value);
  }

  if (isTemporalType(dataType) && /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?)?$/.test(value)) {
    return value;
  }

  if (isStringLikeType(dataType) && !looksLikeSqlDefaultExpression(value)) {
    return value;
  }

  // Keep expression defaults as raw SQL so functions like CURRENT_TIMESTAMP run in the database.
  return generatedSqlExpression(value);
}
function parseLocalDate(str: string): Date {
  const [y, m, d] = str.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function ensureRange(start: Date, end: Date): [Date, Date] {
  if (start.getTime() > end.getTime()) {
    console.warn("[dbx] date range reversed, swapping start/end", start, end);
    return [end, start];
  }
  return [start, end];
}

function randDate(start: Date, end: Date): string {
  [start, end] = ensureRange(start, end);
  return formatLocalDate(new Date(start.getTime() + Math.random() * (end.getTime() - start.getTime())));
}

function randTimestamp(start: Date, end: Date): string {
  [start, end] = ensureRange(start, end);
  const d = new Date(start.getTime() + Math.random() * (end.getTime() - start.getTime()));
  const date = formatLocalDate(d);
  const h = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  const s = String(d.getSeconds()).padStart(2, "0");
  return `${date} ${h}:${min}:${s}`;
}
function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

// Credit card data
const ccPrefixMap: Record<string, string[]> = {
  american_express: ["34", "37"],
  jcb: ["3528", "3529", "3530", "3531", "3532", "3533", "3534", "3535", "3536", "3537", "3538", "3539"],
  mastercard: ["51", "52", "53", "54", "55", "2221", "2222", "2223", "2224", "2225", "2226", "2227", "2228", "2229", "23", "24", "25", "26", "270", "271", "2720"],
  unionpay: ["62", "623", "624", "625", "626", "627", "628"],
  visa: ["4"],
};
const ccLengthMap: Record<string, number> = {
  american_express: 15,
  jcb: 16,
  mastercard: 16,
  unionpay: 16,
  visa: 16,
};
const ccLabelMap: Record<string, string> = {
  american_express: "American Express",
  jcb: "JCB",
  mastercard: "MasterCard",
  unionpay: "UnionPay",
  visa: "Visa",
};

function luhnCheck(numStr: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = numStr.length - 1; i >= 0; i--) {
    let d = parseInt(numStr.charAt(i), 10);
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function generateLuhnCard(prefix: string, length: number): string {
  const body: number[] = prefix.split("").map((c) => parseInt(c, 10));
  while (body.length < length - 1) body.push(randDigit());
  for (let check = 0; check < 10; check++) {
    const candidate = body.join("") + String(check);
    if (luhnCheck(candidate)) return candidate;
  }
  return body.join("") + "0";
}

// Company name word banks
const companyPrefixes: Record<string, string[]> = {
  en: ["Alpha", "Beta", "Global", "Prime", "Apex", "Nexus", "Atlas", "Vertex", "Zenith", "Acme"],
  zh_pinyin: ["Hua", "Zhong", "Da", "Xin", "Guo", "Tai", "Sheng", "Long", "Dong", "Nan"],
  zh_eng: ["Hua", "Zhong", "Da", "Xin", "Great", "New", "China", "Oriental", "Pacific", "Golden"],
  zh_hans: ["华", "中", "大", "新", "国", "泰", "盛", "龙", "东方", "金"],
  ja_romaji: ["Abe", "Sato", "Suzuki", "Takahashi", "Tanaka", "Watanabe", "Ito", "Yamamoto"],
  ja: ["アベ", "サトウ", "スズキ", "タカハシ", "タナカ", "ワタナベ"],
};
const companyMiddles: Record<string, string[]> = {
  en: ["Consulting", "Technologies", "Solutions", "Enterprises", "Industries", "Systems", "Holdings", "Services", "Digital", "Media"],
  zh_pinyin: ["Keji", "Shangmao", "Gongcheng", "Fuwu", "Zixun", "Chuangxin", "Touzi", "Wenhua", "Dianzi"],
  zh_eng: ["Tech", "Trading", "Industry", "Services", "Consulting", "Investment", "Digital", "Media", "Enterprise"],
  zh_hans: ["科技", "商贸", "工程", "服务", "咨询", "创新", "投资", "文化", "电子"],
  ja_romaji: ["Kigyo", "Sangyo", "Service", "Tech", "Consulting", "Media", "Digital", "System"],
  ja: ["企業", "産業", "サービス", "テック", "コンサルティング", "メディア"],
};
const companySuffixes: Record<string, string[]> = {
  en: ["Inc.", "Ltd.", "Corporation", "Company", "LLC", "Group"],
  zh_pinyin: ["Gongsi", "Jituan", "Youxian gongsi"],
  zh_eng: ["Co., Ltd.", "Inc.", "Ltd.", "Corporation", "Group"],
  zh_hans: ["有限公司", "股份有限公司", "集团", "公司"],
  ja_romaji: ["K.K.", "Co., Ltd.", "Kabushiki-gaisha"],
  ja: ["株式会社", "合同会社", "有限会社"],
};

function generateCompanyName(lang: string): string {
  const pf = companyPrefixes[lang] ?? companyPrefixes["en"];
  const md = companyMiddles[lang] ?? companyMiddles["en"];
  const sf = companySuffixes[lang] ?? companySuffixes["en"];
  return `${pick(pf)} ${pick(md)} ${pick(sf)}`.trim();
}

// Department / industry data
const departmentByLang: Record<string, string[]> = {
  en: ["Engineering", "Marketing", "Sales", "Human Resources", "Finance", "Operations", "Research and Development", "Customer Support", "Legal", "IT", "Design", "Purchasing"],
  zh: ["研发部", "市场部", "销售部", "人力资源部", "财务部", "运营部", "研发中心", "客户支持部", "法务部", "信息技术部", "设计部", "采购部"],
  zh_hant: ["研發部", "市場部", "銷售部", "人力資源部", "財務部", "營運部", "研發中心", "客戶支援部", "法務部", "資訊技術部", "設計部", "採購部"],
  ja: ["エンジニアリング", "マーケティング", "営業", "人事", "経理", "オペレーション", "研究開発", "カスタマーサポート", "法務", "IT", "デザイン", "購買"],
};

const industryByLang: Record<string, string[]> = {
  en: ["Technology", "Healthcare", "Finance", "Education", "Manufacturing", "Retail", "Media", "Energy", "Real Estate", "Transportation", "Telecommunications", "Agriculture", "Hospitality", "Pharmaceutical", "Automotive", "Logistics", "Construction", "Entertainment"],
  zh: ["科技", "医疗保健", "金融", "教育", "制造业", "零售", "媒体", "能源", "房地产", "交通运输", "电信", "农业", "酒店业", "制药", "汽车", "物流", "建筑", "娱乐"],
  zh_hant: ["科技", "醫療保健", "金融", "教育", "製造業", "零售", "媒體", "能源", "房地產", "交通運輸", "電信", "農業", "酒店業", "製藥", "汽車", "物流", "建築", "娛樂"],
  ja: ["テクノロジー", "医療", "金融", "教育", "製造業", "小売", "メディア", "エネルギー", "不動産", "運輸", "通信", "農業", "ホスピタリティ", "製薬", "自動車", "物流", "建設", "エンターテイメント"],
};

// Address data
const addressStreets: Record<string, string[]> = {
  us: ["Main St", "Oak Ave", "Elm Rd", "Park Blvd", "Lake Dr", "Hill St", "Washington Blvd", "2nd Ave"],
  uk: ["Oxford Street", "Abbey Road", "Baker Street", "Piccadilly", "Downing Street", "Regent Street"],
  cn: ["No. 88, YuShuang Road", "No. 128, Nanjing West Road", "No. 56, RenMin Avenue", "No. 201, ZhongShan Road"],
  jp: ["1-1-1, Marunouchi", "2-3-1, Shibuya", "3-2-1, Ginza", "1-5-2, Shinjuku"],
};
const addressApts: Record<string, string[]> = {
  us: ["Apt #203", "Unit 5", "Suite 300", "#4B", "Floor 7"],
  uk: ["Flat 3", "Apartment 5B", "Studio 2", "Suite 12"],
  cn: ["Building A, Unit 301", "Room 202, Block B", "Unit 1105"],
  jp: ["Building #2, 3F", "Room 402", "Tower A, 15F"],
};

function generateAddress(type: string, region: string): string {
  const streets = addressStreets[region] ?? addressStreets["us"];
  const apts = addressApts[region] ?? addressApts["us"];
  if (type === "line1") {
    if (region === "cn" || region === "jp") return pick(streets);
    return `${randInt(1, 9999)} ${pick(streets)}`;
  }
  if (type === "line2") return pick(apts);
  if (region === "cn" || region === "jp") return `${randInt(1, 999)} ${pick(streets)}, ${pick(apts)}`;
  return `${randInt(1, 9999)} ${pick(streets)}, ${pick(apts)}`;
}

// City data
const cityData: Record<string, { en: string; native: string }[]> = {
  us: [
    { en: "New York", native: "New York" },
    { en: "Los Angeles", native: "Los Angeles" },
    { en: "Chicago", native: "Chicago" },
    { en: "San Francisco", native: "San Francisco" },
    { en: "Boston", native: "Boston" },
    { en: "Seattle", native: "Seattle" },
    { en: "Washington, D.C.", native: "Washington, D.C." },
    { en: "Miami", native: "Miami" },
  ],
  uk: [
    { en: "London", native: "London" },
    { en: "Manchester", native: "Manchester" },
    { en: "Birmingham", native: "Birmingham" },
    { en: "Liverpool", native: "Liverpool" },
    { en: "Edinburgh", native: "Edinburgh" },
    { en: "Glasgow", native: "Glasgow" },
  ],
  cn: [
    { en: "Beijing", native: "北京" },
    { en: "Shanghai", native: "上海" },
    { en: "Guangzhou", native: "广州" },
    { en: "Shenzhen", native: "深圳" },
    { en: "Chengdu", native: "成都" },
    { en: "Hangzhou", native: "杭州" },
    { en: "Nanjing", native: "南京" },
    { en: "Xi'an", native: "西安" },
  ],
  jp: [
    { en: "Tokyo", native: "東京" },
    { en: "Osaka", native: "大阪" },
    { en: "Kyoto", native: "京都" },
    { en: "Yokohama", native: "横浜" },
    { en: "Nagoya", native: "名古屋" },
    { en: "Sapporo", native: "札幌" },
    { en: "Fukuoka", native: "福岡" },
  ],
};

// Country / region data
const countryData: Array<{ code: string; en: string; zh: string; zh_hant: string; ja: string }> = [
  { code: "US", en: "United States", zh: "美国", zh_hant: "美國", ja: "アメリカ合衆国" },
  { code: "CN", en: "China", zh: "中国", zh_hant: "中國", ja: "中国" },
  { code: "JP", en: "Japan", zh: "日本", zh_hant: "日本", ja: "日本" },
  { code: "GB", en: "United Kingdom", zh: "英国", zh_hant: "英國", ja: "イギリス" },
  { code: "DE", en: "Germany", zh: "德国", zh_hant: "德國", ja: "ドイツ" },
  { code: "FR", en: "France", zh: "法国", zh_hant: "法國", ja: "フランス" },
  { code: "CA", en: "Canada", zh: "加拿大", zh_hant: "加拿大", ja: "カナダ" },
  { code: "AU", en: "Australia", zh: "澳大利亚", zh_hant: "澳洲", ja: "オーストラリア" },
  { code: "IN", en: "India", zh: "印度", zh_hant: "印度", ja: "インド" },
  { code: "BR", en: "Brazil", zh: "巴西", zh_hant: "巴西", ja: "ブラジル" },
  { code: "RU", en: "Russia", zh: "俄罗斯", zh_hant: "俄羅斯", ja: "ロシア" },
  { code: "KR", en: "South Korea", zh: "韩国", zh_hant: "韓國", ja: "韓国" },
  { code: "IT", en: "Italy", zh: "意大利", zh_hant: "意大利", ja: "イタリア" },
  { code: "ES", en: "Spain", zh: "西班牙", zh_hant: "西班牙", ja: "スペイン" },
  { code: "MX", en: "Mexico", zh: "墨西哥", zh_hant: "墨西哥", ja: "メキシコ" },
];

// Product data
const productCategoryByLang: Record<string, string[]> = {
  en: ["Electronics", "Clothing", "Food", "Books", "Home Goods", "Sports", "Toys", "Beauty", "Furniture", "Automotive", "Garden", "Pet Supplies", "Video Games", "Music Instruments", "Office Supplies"],
  zh: ["电子", "服装", "食品", "图书", "家居", "运动", "玩具", "美妆", "家具", "汽车用品", "园艺", "宠物用品", "视频游戏", "乐器", "办公用品"],
  zh_hant: ["電子", "服裝", "食品", "圖書", "家居", "運動", "玩具", "美妝", "家具", "汽車用品", "園藝", "寵物用品", "視頻遊戲", "樂器", "辦公用品"],
  ja: ["電子機器", "衣料品", "食品", "書籍", "家財", "スポーツ", "玩具", "美容", "家具", "自動車用品", "ガーデニング", "ペット用品", "ビデオゲーム", "楽器", "オフィス用品"],
};

const colorByLang: Record<string, string[]> = {
  en: ["Red", "Blue", "Green", "Black", "White", "Yellow", "Purple", "Orange", "Pink", "Brown", "Gray", "Cyan", "Jasmine", "Teal", "Maroon", "Navy", "Olive", "Coral"],
  zh: ["红色", "蓝色", "绿色", "黑色", "白色", "黄色", "紫色", "橙色", "粉色", "棕色", "灰色", "青色", "茉莉色", "蓝绿色", "褐红色", "藏青", "橄榄", "珊瑚色"],
  zh_hant: ["紅色", "藍色", "綠色", "黑色", "白色", "黃色", "紫色", "橙色", "粉色", "棕色", "灰色", "青色", "茉莉色", "藍綠色", "褐紅色", "藏青", "橄欖", "珊瑚色"],
  ja: ["赤", "青", "緑", "黒", "白", "黄色", "紫", "オレンジ", "ピンク", "茶色", "灰色", "シアン", "ジャスミン", "ティール", "えんじ色", "ネイビー", "オリーブ", "コーラル"],
};

const sizeByLang: Record<string, string[]> = {
  en: ["XS", "S", "M", "L", "XL", "XXL", "XXXL", "One Size"],
  zh: ["特小", "小", "中", "大", "加大", "特大", "超特大", "均码"],
  zh_hant: ["特小", "小", "中", "大", "加大", "特大", "超特大", "均碼"],
  ja: ["XS", "S", "M", "L", "XL", "XXL", "XXXL", "フリーサイズ"],
};

function jumbleWord(word: string): string {
  const letters = word.split("");
  for (let i = letters.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [letters[i], letters[j]] = [letters[j], letters[i]];
  }
  return letters.join("");
}

function randFromCharSet(charSet: string, n: number): string {
  return Array.from({ length: n }, () => charSet.charAt(Math.floor(Math.random() * charSet.length))).join("");
}

function generateBarcode(type: string): string {
  const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10).toString()).join("");
  switch (type) {
    case "ean8":
      return digits(8);
    case "ean13":
      return digits(13);
    case "upca":
      return digits(12);
    case "upce":
      return digits(6);
    case "isbn":
      return `978${digits(10)}`;
    case "code39": {
      const letters = Array.from({ length: 3 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
      return `${letters}-${digits(4)}`;
    }
    default:
      return digits(13);
  }
}

function generateSkuFromPattern(pattern: string): string {
  const letterCharSet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const digitCharSet = "0123456789";
  let result = "";
  const tokens = pattern.split(/([{}[\]-])/).filter(Boolean);
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "(" || t === ")") {
      i++;
      continue;
    }
    if (t === "[") {
      const charSetToken = tokens[i + 1];
      i += 2;
      let charSet = "";
      if (charSetToken?.includes("A-F") || charSetToken?.includes("A-Z")) {
        charSet = letterCharSet;
      } else if (charSetToken?.includes("0-9")) {
        charSet = digitCharSet;
      } else {
        charSet = letterCharSet + digitCharSet;
      }
      i++;
      let count = 1;
      if (tokens[i] === "{") {
        i++;
        count = parseInt(tokens[i], 10) || 1;
        i += 2;
      }
      result += randFromCharSet(charSet, count);
      continue;
    }
    if (t === "-") {
      result += "-";
      i++;
      continue;
    }
    i++;
  }
  if (!result) {
    return `${randFromCharSet("ABCDEF", 2)}-${randFromCharSet("ABCDEF", 2)}-${randFromCharSet("0123456789", 4)}-${randFromCharSet("ABCDEFGHIJKLMNOPQRSTUVWXYZ", 1)}`;
  }
  return result;
}

function generateIPv6(): string {
  const groups: string[] = [];
  for (let i = 0; i < 8; i++) {
    groups.push(
      Math.floor(Math.random() * 65536)
        .toString(16)
        .padStart(4, "0"),
    );
  }
  return groups.join(":");
}

// ============================================================
// ID Numbers (证件号)
// ============================================================

const areaCodes = [
  "110101",
  "110105",
  "110108",
  "120101",
  "120103",
  "130102",
  "130105",
  "210102",
  "210105",
  "210203",
  "310101",
  "310104",
  "310115",
  "320102",
  "320105",
  "330102",
  "330106",
  "340102",
  "340104",
  "350102",
  "360102",
  "370102",
  "370202",
  "410102",
  "410105",
  "420102",
  "420106",
  "430102",
  "440103",
  "440106",
  "440303",
  "440305",
  "450102",
  "460105",
  "500103",
  "510104",
  "510107",
  "520102",
  "530102",
  "540102",
  "610103",
  "620102",
  "630102",
  "640104",
  "650102",
];

function generateIdCard(): string {
  const area = pick(areaCodes);
  const year = randInt(1960, 2005).toString();
  const month = randInt(1, 12).toString().padStart(2, "0");
  const day = randInt(1, 28).toString().padStart(2, "0");
  const seq = randInt(1, 999).toString().padStart(3, "0");
  const first17 = `${area}${year}${month}${day}${seq}`;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checks = ["1", "0", "X", "9", "8", "7", "6", "5", "4", "3", "2"];
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += parseInt(first17[i]) * weights[i];
  const check = checks[sum % 11];
  return `${first17}${check}`;
}

function generatePassport(): string {
  const prefixes = ["E", "G", "E", "E", "E", "H", "P"];
  const prefix = pick(prefixes);
  const digits = Array.from({ length: 7 }, () => Math.floor(Math.random() * 10).toString()).join("");
  return `${prefix}${digits}`;
}

function generateHKMacauPass(): string {
  const prefixes = ["C", "W", "H"];
  const prefix = pick(prefixes);
  const digits = Array.from({ length: 8 }, () => Math.floor(Math.random() * 10).toString()).join("");
  return `${prefix}${digits}`;
}

function generateTaiwanPass(): string {
  const digits = Array.from({ length: 8 }, () => Math.floor(Math.random() * 10).toString()).join("");
  return `T${digits}`;
}

function generateUSCC(): string {
  const firstPart = "91310115MA";
  const randChars = randFromCharSet("ABCDEFGHJKLMNPQRSTUVWXY23456789", 6);
  const randDigits = Array.from({ length: 4 }, () => Math.floor(Math.random() * 10).toString()).join("");
  return `${firstPart}${randChars}${randDigits}`;
}

const bankBins = ["622202", "622700", "621700", "622848", "621559", "621798", "622208", "622280", "621661", "621785", "622838", "622510", "622698", "622690", "622556", "622588", "621286", "622218", "622506", "622622", "622696", "621483", "621299", "622155", "622156"];

function luhnCalculateCheckDigit(numStr: string): string {
  let sum = 0;
  const digits = numStr.split("").map(Number);
  for (let i = 0; i < digits.length; i++) {
    let d = digits[digits.length - 1 - i];
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  const check = (10 - (sum % 10)) % 10;
  return check.toString();
}

function generateBankCard(): string {
  const bin = pick(bankBins);
  const middle = Array.from({ length: 10 }, () => Math.floor(Math.random() * 10).toString()).join("");
  const first15 = `${bin}${middle}`;
  const check = luhnCalculateCheckDigit(first15);
  return `${first15}${check}`;
}

function generateDriversLicense(): string {
  return generateIdCard();
}

function generateIdNumber(params?: GeneratorParams): string {
  const types = params?.idTypes?.length ? params.idTypes : ["id_card"];
  const type = pick(types);
  switch (type) {
    case "id_card":
      return generateIdCard();
    case "passport":
      return generatePassport();
    case "hk_macau_pass":
      return generateHKMacauPass();
    case "taiwan_pass":
      return generateTaiwanPass();
    case "uscc":
      return generateUSCC();
    case "bank_card":
      return generateBankCard();
    case "drivers_license":
      return generateDriversLicense();
    case "custom":
      if (params?.idCustomPattern) return generateSkuFromPattern(params.idCustomPattern);
      return Array.from({ length: 10 }, () => Math.floor(Math.random() * 10).toString()).join("");
    default:
      return generateIdCard();
  }
}

// Extension categories
const extensionCategoryMap: Record<string, string[]> = {
  image: [".jpg", ".jpeg", ".png", ".gif", ".bmp", ".svg", ".webp", ".tiff"],
  document: [".txt", ".pdf", ".doc", ".docx", ".rtf", ".odt"],
  spreadsheet: [".xls", ".xlsx", ".csv", ".ods", ".tsv"],
  presentation: [".ppt", ".pptx", ".odp", ".key"],
  audio: [".mp3", ".wav", ".flac", ".aac", ".ogg", ".m4a"],
  video: [".mp4", ".avi", ".mov", ".mkv", ".wmv", ".flv"],
  code: [".js", ".ts", ".py", ".java", ".cpp", ".c", ".h", ".rs", ".go", ".rb", ".php"],
  archive: [".zip", ".rar", ".7z", ".tar", ".gz", ".bz2"],
  web: [".html", ".htm", ".css", ".json", ".xml", ".yml", ".yaml"],
  database: [".db", ".sqlite", ".sql", ".mdb", ".accdb"],
};

function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

function generateFilePath(params?: GeneratorParams): string {
  const cat = params?.extensionCategory ?? "image";
  const exts = extensionCategoryMap[cat] ?? extensionCategoryMap.image;
  const ext = pick(exts);
  const types = params?.pathTypes?.length ? params.pathTypes : ["linux"];
  const t = pick(types);
  const includeName = params?.includeFileName ?? true;
  const nameBases = ["report", "doc", "img", "photo", "backup", "config", "data", "file"];
  const randNum = randInt(1, 999999);
  const fileName = `${pick(nameBases)}_${randNum}${ext}`;
  if (t === "windows") {
    const baseDirs = ["Users", "Program Files", "ProgramData", "Windows", "Temp"];
    const userDirs = ["Administrator", "User", "Admin", "Guest"];
    const folders = ["Documents", "Downloads", "Pictures", "Music", "Videos", "Desktop"];
    const base = `C:\\${pick(baseDirs)}\\${pick(userDirs)}\\${pick(folders)}`;
    return includeName ? `${base}\\${fileName}` : base;
  }
  if (t === "macos") {
    const users = ["administrator", "user", "admin", "guest"];
    const folders = ["Documents", "Downloads", "Pictures", "Music", "Movies", "Desktop", "Library", "Applications"];
    const base = `/Users/${pick(users)}/${pick(folders)}`;
    return includeName ? `${base}/${fileName}` : base;
  }
  const baseDirs = ["home", "opt", "var", "usr", "tmp", "root"];
  const users = ["user", "admin", "root", "ubuntu", "deploy"];
  const folders = ["documents", "downloads", "pictures", "music", "videos", "projects", "data", "logs"];
  const bd = pick(baseDirs);
  const base = bd === "home" ? `/home/${pick(users)}/${pick(folders)}` : `/${bd}/${pick(folders)}`;
  return includeName ? `${base}/${fileName}` : base;
}

function generateFileName(params?: GeneratorParams): string {
  const nameBases = ["report", "photo", "backup", "config", "data", "file", "doc", "img", "project", "output", "result"];
  const base = pick(nameBases);
  const num = randInt(1, 999999);
  if (!params?.includeExtension) return `${base}_${num}`;
  const cat = params?.extensionCategory ?? "image";
  const exts = extensionCategoryMap[cat] ?? extensionCategoryMap.image;
  return `${base}_${num}${pick(exts)}`;
}

function generateFileExtension(params?: GeneratorParams): string {
  const cat = params?.extensionCategory ?? "image";
  const exts = extensionCategoryMap[cat] ?? extensionCategoryMap.image;
  return pick(exts);
}

function generateUrl(params?: GeneratorParams): string {
  const defaultSubs = ["auth.", "drive.", "image.", "www.", "api.", "mail.", "shop.", "blog."];
  const defaultTlds = [".biz", ".co.jp", ".com", ".cn", ".org", ".net", ".io", ".dev", ".xyz"];
  const baseDomains = ["example", "test", "demo", "sample", "meyer80", "acme", "contoso", "fabrikam"];
  const paths = ["ToysGames", "home", "about", "products", "login", "dashboard", "items", "search", "profile", "settings"];
  const subs = params?.urlSubdomains ? splitLines(params.urlSubdomains) : defaultSubs;
  const tlds = params?.urlTlds ? splitLines(params.urlTlds) : defaultTlds;
  const sub = subs.length ? pick(subs) : "www.";
  const tld = tlds.length ? pick(tlds) : ".com";
  return `https://${sub}${pick(baseDomains)}${tld}/${pick(paths)}`;
}

function generateHostname(params?: GeneratorParams): string {
  const defaultSubs = ["auth.", "drive.", "image.", "www.", "api.", "mail.", "shop.", "blog."];
  const defaultTlds = [".biz", ".co.jp", ".com", ".cn", ".org", ".net", ".io", ".dev", ".xyz"];
  const baseDomains = ["example", "test", "demo", "sample", "meyer80", "acme", "contoso", "fabrikam"];
  const subs = params?.urlSubdomains ? splitLines(params.urlSubdomains) : defaultSubs;
  const tlds = params?.urlTlds ? splitLines(params.urlTlds) : defaultTlds;
  const sub = subs.length ? pick(subs) : "www.";
  const tld = tlds.length ? pick(tlds) : ".com";
  return `${sub}${pick(baseDomains)}${tld}`;
}

function transformText(text: string, mode: string): string {
  if (mode === "upper") return text.toUpperCase();
  if (mode === "lower") return text.toLowerCase();
  if (mode === "title") return text.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
  return text;
}

function generateEmail(): string {
  return `${pick(firstNames).toLowerCase()}.${pick(lastNames).toLowerCase()}@${pick(domains)}`;
}
function generatePhone(params?: GeneratorParams): string {
  const regions = params?.phoneRegions?.length ? params.phoneRegions : ["us"];
  const region = pick(regions);
  const separator = params?.phoneSeparator === true;
  const format = params?.phoneFormat ?? "domestic";
  let phone: string;

  if (region === "uk") {
    const first = randInt(1000, 9999);
    const second = randInt(100000, 999999);
    phone = separator ? `${first} ${second}` : `+44${first}${second}`;
  } else if (region === "jp") {
    const first = randInt(10, 99);
    const second = randInt(1000, 9999);
    const third = randInt(1000, 9999);
    phone = separator ? `0${first}-${second}-${third}` : `+810${first}${second}${third}`;
  } else if (region === "cn" || region === "other") {
    const first = randInt(130, 199);
    const second = randInt(1000, 9999);
    const third = randInt(1000, 9999);
    const domestic = separator ? `${first}-${second}-${third}` : `${first}${second}${third}`;
    phone = format === "international" ? `+86${domestic.replace(/[^0-9]/g, "")}` : domestic;
  } else {
    const first = randInt(200, 999);
    const second = randInt(100, 999);
    const third = randInt(1000, 9999);
    phone = separator ? `(${first}) ${second}-${third}` : `+1${first}${second}${third}`;
  }

  const maxLength = params?.maxLength;
  if (maxLength === undefined || !Number.isFinite(maxLength) || maxLength < 1 || phone.length <= maxLength) return phone;
  const digits = phone.replace(/\D/g, "");
  return digits.length <= maxLength ? digits : digits.slice(-Math.floor(maxLength));
}
function generateIP(): string {
  return `${randInt(1, 255)}.${randInt(0, 255)}.${randInt(0, 255)}.${randInt(1, 255)}`;
}
function generateMAC(): string {
  return Array.from({ length: 6 }, () => randInt(0, 255).toString(16).padStart(2, "0").toUpperCase()).join(":");
}

function pickLang(languages: string[] | undefined, fallback: string): string {
  if (languages && languages.length) return pick(languages);
  return fallback;
}

function formatFullName(first: string, last: string, lang: string): string {
  const cjkNative = new Set(["zh_hans", "zh_hant", "ja"]);
  const cjkRomanized = new Set(["zh_pinyin", "ja_romaji"]);
  if (cjkNative.has(lang)) return `${last}${first}`;
  if (cjkRomanized.has(lang)) return `${last} ${first}`;
  return `${first} ${last}`;
}

const GeneratorFunctions: Record<string, (params?: GeneratorParams) => string> = {
  full_name: (params) => {
    const lang = params?.languages?.[0] ?? "en";
    const fnMap: Record<string, string[]> = {
      en: firstNames,
      zh_hans: ["伟", "芳", "娜", "秀英", "敏", "静", "丽", "强", "磊", "洋"],
      zh_hant: ["偉", "芳", "娜", "秀英", "敏", "靜", "麗", "強", "磊", "洋"],
      ja: ["翼", "桜", "翔太", "美咲", "蓮", "結菜", "大輔", "陽子"],
    };
    const lnMap: Record<string, string[]> = {
      en: lastNames,
      zh_hans: ["王", "李", "张", "刘", "陈", "杨", "赵", "黄"],
      zh_hant: ["王", "李", "張", "劉", "陳", "楊", "趙", "黃"],
      ja: ["佐藤", "鈴木", "高橋", "田中", "渡辺"],
    };
    const fn = pick(fnMap[lang] ?? firstNames);
    const ln = pick(lnMap[lang] ?? lastNames);
    const fmt = params?.nameFormat ?? "full";
    if (fmt === "first") return fn;
    if (fmt === "last") return ln;
    return formatFullName(fn, ln, lang);
  },
  email: generateEmail,
  phone: generatePhone,
  gender: (params) => {
    const lang = params?.languages?.[0] ?? "en";
    const map: Record<string, string[]> = {
      en: ["Male", "Female"],
      zh: ["男", "女"],
      zh_hant: ["男", "女"],
      ja: ["男性", "女性"],
    };
    return pick(map[lang] ?? map["en"]);
  },
  title: () => pick(["Mr.", "Ms.", "Dr.", "Prof."]),
  marital_status: (params) => {
    const lang = params?.languages?.[0] ?? "en";
    const map: Record<string, string[]> = {
      en: ["Single", "Married", "Divorced", "Widowed"],
      zh: ["未婚", "已婚", "离异", "丧偶"],
      zh_hant: ["未婚", "已婚", "離異", "喪偶"],
      ja: ["未婚", "既婚", "離婚", "死別"],
    };
    return pick(map[lang] ?? map["en"]);
  },
  job_title: (params) => {
    const lang = params?.languages?.[0] ?? "en";
    const map: Record<string, string[]> = {
      en: ["Software Engineer", "Senior Manager", "Product Designer", "Data Analyst", "DevOps Engineer", "HR Director", "Marketing Lead"],
      zh: ["软件工程师", "高级经理", "产品设计师", "数据分析师", "运维工程师"],
      zh_hant: ["軟體工程師", "高級經理", "產品設計師"],
      ja: ["ソフトウェアエンジニア", "シニアマネージャー", "プロダクトデザイナー"],
    };
    return pick(map[lang] ?? map["en"]);
  },
  social_id: () => `SN${randInt(100000, 999999)}`,
  payment_method: (params) => {
    const vals = (params?.values ?? "Credit Card\nPayPal\nApple Pay\nGoogle Pay\nBank Transfer\nCash\nCryptocurrency")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    return vals.length ? pick(vals) : "Credit Card";
  },
  credit_card_type: (params) => {
    const selected = params?.cardTypes?.length ? params.cardTypes : Object.keys(ccLabelMap);
    const key = pick(selected);
    return ccLabelMap[key] ?? "Visa";
  },
  credit_card_number: (params) => {
    const selected = params?.cardTypes?.length ? params.cardTypes : ["visa"];
    const key = pick(selected);
    const prefix = pick(ccPrefixMap[key] ?? ccPrefixMap["visa"]);
    const length = ccLengthMap[key] ?? 16;
    return generateLuhnCard(prefix, length);
  },
  credit_card_date: (params) => {
    const fmt = params?.ccDateFormat ?? "MM/YY";
    const now = new Date();
    const yearBase = now.getFullYear() + randInt(params?.ccYearOffsetMin ?? 0, params?.ccYearOffsetMax ?? 5);
    const month = randInt(1, 12);
    switch (fmt) {
      case "MM/YYYY":
        return `${pad2(month)}/${yearBase}`;
      case "YYYY-MM":
        return `${yearBase}-${pad2(month)}`;
      case "MM/YY":
      default:
        return `${pad2(month)}/${pad2(yearBase % 100)}`;
    }
  },
  company_name: (params) => generateCompanyName(pickLang(params?.languages, "en")),
  department: (params) => pick(departmentByLang[pickLang(params?.languages, "en")] ?? departmentByLang["en"]),
  industry: (params) => pick(industryByLang[pickLang(params?.languages, "en")] ?? industryByLang["en"]),
  address: (params) => {
    const regions = params?.regions?.length ? params.regions : ["us"];
    const region = pick(regions);
    return generateAddress(params?.addressType ?? "line1", region);
  },
  city: (params) => {
    const regions = params?.regions?.length ? params.regions : ["us"];
    const region = pick(regions);
    const city = pick(cityData[region] ?? cityData["us"]);
    const lang = params?.languages?.[0] ?? "en";
    return lang === "native" ? city.native : city.en;
  },
  region: (params) => {
    const country = pick(countryData);
    const lang = params?.regionLang ?? "en";
    const fmt = params?.regionFormat ?? "name";
    const tf = params?.textTransform ?? "none";
    let text = "";
    if (fmt === "code") text = country.code;
    else if (fmt === "code_name") text = `${country.code} - ${(country as any)[lang] ?? country.en}`;
    else text = (country as any)[lang] ?? country.en;
    return transformText(text, tf);
  },
  product_name: (params) => {
    const keywords = (params?.productKeywords ?? "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (keywords.length === 0) return `${pick(["Premium", "Basic", "Ultra", "Standard"])} ${pick(["Widget", "Gadget", "Tool", "Device"])}`;
    const mode = Math.random();
    if (mode < 0.4) return pick(keywords);
    if (mode < 0.7) return `${pick(keywords)} ${pick(keywords)}`;
    return jumbleWord(pick(keywords).toLowerCase());
  },
  product_category: (params) => pick(productCategoryByLang[pickLang(params?.languages, "en")] ?? productCategoryByLang["en"]),
  color: (params) => pick(colorByLang[pickLang(params?.languages, "en")] ?? colorByLang["en"]),
  size: (params) => pick(sizeByLang[pickLang(params?.languages, "en")] ?? sizeByLang["en"]),
  weight_unit: (params) => {
    const vals = (params?.values ?? "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    return vals.length ? pick(vals) : pick(["kg", "g", "lb", "oz"]);
  },
  barcode: (params) => {
    const selected = params?.barcodeTypes?.length ? params.barcodeTypes : ["ean13"];
    return generateBarcode(pick(selected));
  },
  sku: (params) => generateSkuFromPattern(params?.pattern ?? "([A-F]{2}[-]){2}([0-9]{4}[-])([A-Z])"),
  id_number: generateIdNumber,
  ip_address: (params) => (params?.ipType === "ipv6" ? generateIPv6() : generateIP()),
  mac_address: generateMAC,
  file_path: (params) => generateFilePath(params),
  file_name: (params) => generateFileName(params),
  file_extension: (params) => generateFileExtension(params),
  url: (params) => generateUrl(params),
  hostname: (params) => generateHostname(params),
};

const KnownColumnPatterns: Array<{ pattern: RegExp; generatorKey: string }> = [
  { pattern: /email|e-?mail|mail/i, generatorKey: "email" },
  { pattern: /phone|tel|mobile|cell|fax|telephone/i, generatorKey: "phone" },
  { pattern: /id.?card|idcard|身份证|id.?number|证件号|证件|passport|护照|social.?credit|统一社会|信用代码/i, generatorKey: "id_number" },
  { pattern: /bank.?card|银行卡|bank.?account/i, generatorKey: "id_number" },
  { pattern: /driver.?license|drivers?|驾驶证|驾照/i, generatorKey: "id_number" },
  { pattern: /first.?name|fname|given.?name/i, generatorKey: "full_name" },
  { pattern: /last.?name|lname|surname|family.?name/i, generatorKey: "full_name" },
  { pattern: /full.?name|name|user.?name|username|nickname|nick.?name/i, generatorKey: "full_name" },
  { pattern: /gender|sex/i, generatorKey: "gender" },
  { pattern: /city|town|municipality/i, generatorKey: "city" },
  { pattern: /country|province|state|region/i, generatorKey: "city" },
  { pattern: /zip|postal.?code|postcode/i, generatorKey: "number" },
  { pattern: /address|street|district|county/i, generatorKey: "address" },
  { pattern: /url|website|link|homepage|href|weburl/i, generatorKey: "url" },
  { pattern: /ip$/i, generatorKey: "ip_address" },
  { pattern: /ip.?address|ipv4|ipv6/i, generatorKey: "ip_address" },
  { pattern: /mac.?address|mac$/i, generatorKey: "mac_address" },
  { pattern: /uuid|guid/i, generatorKey: "uuid" },
  { pattern: /company|corp|organization|org|brand/i, generatorKey: "company_name" },
  { pattern: /department|dept|division/i, generatorKey: "department" },
  { pattern: /color|colour/i, generatorKey: "color" },
  { pattern: /title|position|job.?title|role/i, generatorKey: "job_title" },
  { pattern: /description|comment|note|summary|bio|content|body|detail|remark|memo|intro|introduction|overview/i, generatorKey: "text" },
  { pattern: /status|state/i, generatorKey: "enum" },
  { pattern: /barcode|upc|ean|qr.?code/i, generatorKey: "barcode" },
  { pattern: /sku/i, generatorKey: "sku" },
  { pattern: /product.?name|product$/i, generatorKey: "product_name" },
  { pattern: /category|type|kind|classification/i, generatorKey: "product_category" },
  { pattern: /size$/i, generatorKey: "size" },
  { pattern: /weight|weight.?unit|unit.?weight|weight.?unit|weight.?type/i, generatorKey: "weight_unit" },
  { pattern: /file.?path|filePath|directory|dir$/i, generatorKey: "file_path" },
  { pattern: /file.?name|filename|original.?name|file.?original.?name/i, generatorKey: "file_name" },
  { pattern: /file.?extension|ext$|filetype|file.?type/i, generatorKey: "file_extension" },
  { pattern: /hostname|host$/i, generatorKey: "hostname" },
  { pattern: /version|ver$/i, generatorKey: "text" },
  { pattern: /language|locale$/i, generatorKey: "text" },
  { pattern: /currency|currency.?code|currency.?name/i, generatorKey: "text" },
  { pattern: /slug|permalink|alias|url.?slug|key$/i, generatorKey: "text" },
  { pattern: /tag|keyword|labels|tags$/i, generatorKey: "text" },
  { pattern: /level|tier|stage|phase|channel|source|platform/i, generatorKey: "text" },
  { pattern: /owner|creator|author|created_by|updated_by|modified_by|operator|user$/i, generatorKey: "full_name" },
];

/**
 * Column metadata carries the full SQL type, modifiers included: `time(3)`,
 * `bit(1)`, `numeric(10,2)`, `character varying(64)`,
 * `timestamp(6) without time zone`. Comparing that raw string made every
 * comparison below miss the moment a modifier was present — `time(3)` and
 * `bit(1)` columns fell through to the plain text generator and received values
 * the server rejects for that column (#12994). Strip the modifiers and collapse
 * whitespace so the classifier sees the bare type name.
 *
 * `tinyint(1)` is the one type that still needs its modifier, which is why
 * {@link isBooleanColumnType} looks at the original string.
 */
export function normalizeColumnDataType(dataType: string): string {
  return dataType
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const BOOLEAN_COLUMN_TYPE_RE = /^(?:bool|boolean|bit)$/;
const TINYINT_BOOLEAN_WIDTH_RE = /^tinyint\s*\(\s*1\s*\)$/;
const BIT_WIDTH_RE = /^bit\s*\(\s*(\d+)\s*\)$/;

/** `bool` / `boolean` / `bit(1)` / MySQL's `tinyint(1)` all hold a boolean flag. */
export function isBooleanColumnType(dataType: string): boolean {
  const raw = dataType.toLowerCase().trim();
  if (TINYINT_BOOLEAN_WIDTH_RE.test(raw)) return true;
  const bitWidth = BIT_WIDTH_RE.exec(raw);
  if (bitWidth) return Number(bitWidth[1]) === 1;
  return BOOLEAN_COLUMN_TYPE_RE.test(normalizeColumnDataType(raw));
}

const BIT_COLUMN_TYPE_RE = /^(bit|varbit)(?:\s+varying)?\s*(?:\(\s*(\d+)\s*\))?$/;

export interface BitColumnShape {
  /** Number of bits the column stores; 1 for a bare `bit`. */
  width: number;
  /** `bit varying` / `varbit` accept any length up to `width`. */
  varying: boolean;
}

/**
 * Width and variability of a `bit` family column, or null for every other type.
 * PostgreSQL and MySQL keep the declared width in the type text (`bit(8)`,
 * `bit varying(8)`, `varbit(8)`), and a value written to those columns must
 * have exactly that many bits, so the generator needs the width rather than
 * just the bare type name (#13014). The raw type text is parsed here because
 * {@link normalizeColumnDataType} strips the parenthesized modifier.
 */
export function bitColumnShape(dataType: string): BitColumnShape | null {
  const match = BIT_COLUMN_TYPE_RE.exec(dataType.toLowerCase().replace(/\s+/g, " ").trim());
  if (!match) return null;
  const varying = match[1] === "varbit" || /varying/.test(match[0]);
  return { width: match[2] ? Number(match[2]) : 1, varying };
}

/**
 * `serial` and its aliases are the only types whose name contains "serial":
 * PostgreSQL's `serial` / `smallserial` / `bigserial` pseudo-type (and the
 * `serial2` / `serial4` / `serial8` spellings). Matching the substring instead
 * classified any other type whose text mentions serial, such as the
 * `serial_number_code` column the app-tests cover, as an integer.
 */
const SERIAL_TYPE_RE = /^(?:big|small)?serial[248]?$/;

function isSerialType(dataType: string): boolean {
  return SERIAL_TYPE_RE.test(normalizeColumnDataType(dataType));
}

export function findGeneratorKey(columnName: string, dataType: string, isAutoIncrement?: boolean): string {
  if (isAutoIncrement) return "sequence";
  const type = normalizeColumnDataType(dataType);
  // `serial` / `bigserial` increment by definition, so they stay on the sequence
  // generator even when the driver does not report a default for them.
  if (isSerialType(dataType)) return "sequence";
  const isNumeric = /^number$/.test(type) || type.includes("int") || type.includes("bool") || /^bit\b/.test(type) || type.includes("decimal") || type.includes("numeric") || type.includes("float") || type.includes("double") || type === "real";
  const isDateTime = type.includes("date") || type.includes("timestamp") || /^time\b/.test(type);
  const isBinary = type.includes("binary") || type.includes("blob") || type.includes("bytea");
  const isBoolType = isBooleanColumnType(dataType);
  const bitShape = bitColumnShape(dataType);
  const isBoolName = /^(is|has|had|can|did|enable|disable|allow|use|visible|deleted|active|flag)[_-]?/i.test(columnName);
  // A wider `bit(n)` / `bit varying(n)` column stores a bit string of exactly
  // n bits, so it gets its own generator that honours the width; only `bit(1)`
  // (and the bare `bit` boolean spellings) stay on the 0/1 enum. Checked before
  // the numeric/date/binary split because `varbit` matches none of them.
  if (bitShape && (bitShape.varying || bitShape.width > 1)) return "bitmask";
  if (isNumeric || isDateTime || isBinary) {
    if (isBoolType || /^bit\b/.test(type) || (isNumeric && isBoolName)) return "enum";
    if (/status|state/i.test(columnName)) return "enum";
    if (isNumeric) return "number";
    // `time`, `time(6)` and `time without time zone` must not fall through to the
    // datetime generator: a full timestamp is not a valid value for a TIME column.
    if (/^time\b/.test(type)) return "time";
    if (isDateTime) return "datetime";
    if (isBinary) return "text";
  }
  for (const { pattern, generatorKey } of KnownColumnPatterns) {
    if (pattern.test(columnName)) return generatorKey;
  }
  if (type.includes("char") || type.includes("text") || type.includes("varchar") || type === "clob") return "text";
  if (type.includes("uuid") || type.includes("guid")) return "uuid";
  return "text";
}

export interface ColumnAttrs {
  dataType: string;
  isPrimaryKey?: boolean;
  isAutoIncrement?: boolean;
  columnDefault?: string | null;
  numericPrecision?: number | null;
  numericScale?: number | null;
  characterMaximumLength?: number | null;
  collation?: string | null;
  codePage?: number;
  /// True when a single-column unique constraint (primary key or unique index)
  /// covers this column on the target table.
  uniqueConstraint?: boolean;
}

function characterLimit(attrs: ColumnAttrs, databaseType?: DatabaseType) {
  const match = /^\s*(n?(?:varchar2?|char))\s*(?:\(\s*(\d+)\s*(byte|char)?\s*\))?\s*$/i.exec(attrs.dataType);
  if (!match) return null;
  const type = match[1].toLowerCase();
  const unit = match[3]?.toLowerCase();
  const length = attrs.characterMaximumLength && attrs.characterMaximumLength > 0 ? attrs.characterMaximumLength : Number(match[2]);
  if (!(length > 0)) return null;
  if (databaseType === "mysql") return { length, bytes: false };
  if (!unit && !type.endsWith("2") && databaseType !== "oracle" && databaseType !== "oceanbase-oracle") return null;
  // Older Oracle metadata may omit the unit. Use the conservative byte budget
  // for regular character columns, never for NCHAR/NVARCHAR2 or explicit CHAR.
  return { length, bytes: unit !== "char" && !type.startsWith("n") };
}

function fitCharacterValue(value: string, limit: { length: number; bytes: boolean }): string {
  if (!limit.bytes && value.length <= limit.length) return value;
  let remaining = limit.length;
  let end = 0;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    const width = !limit.bytes || code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (width > remaining) break;
    remaining -= width;
    end += char.length;
  }
  // An empty string is NULL in Oracle. A single multibyte character may
  // already exceed the budget of a non-null VARCHAR2(1 BYTE).
  return end === 0 && value.length > 0 ? "X" : value.slice(0, end);
}

/** Reject overlong manual edits rather than silently shortening a user's value. */
export function fitsGeneratedPreviewString(column: ColumnAttrs, databaseType: DatabaseType | undefined, value: string): boolean {
  const limit = characterLimit(column, databaseType);
  if (limit) return fitCharacterValue(value, limit) === value;
  const declared = /^\s*(?:n?(?:var)?char|character(?: varying)?)\s*\(\s*(\d+)\s*\)/i.exec(column.dataType);
  const length = column.characterMaximumLength ?? Number(declared?.[1]);
  if (!(length > 0)) return true;
  // SQL Server counts UTF-16 code units for NCHAR and NVARCHAR.
  if (databaseType === "sqlserver" && /^\s*n(?:var)?char\b/i.test(column.dataType)) return value.length <= length;
  if (databaseType === "sqlserver" && /^\s*(?:(?:var)?char|character(?: varying)?)\b/i.test(column.dataType)) {
    // Use COLLATIONPROPERTY rather than guessing a byte budget from a
    // language prefix. Older metadata may only have a collation name.
    const collation = column.collation ?? "";
    const cp = column.codePage || Number(/_CP(\d+)_/i.exec(collation)?.[1]);
    const utf8 = cp === 65001 || /_UTF8$/i.test(collation);
    const dbcs = cp ? [932, 936, 949, 950].includes(cp) : /^(?:SQL_)?(?:Chinese|Japanese|Korean)_/i.test(collation);
    if (!utf8 && dbcs) {
      let remaining = length;
      for (const char of value) {
        const code = char.charCodeAt(0);
        const halfWidthKana = (cp === 932 || (!cp && /^Japanese_/i.test(collation))) && code >= 0xff61 && code <= 0xff9f;
        remaining -= code < 128 || halfWidthKana ? 1 : 2;
        if (remaining < 0) return false;
      }
      return true;
    }
    const singleByte = cp ? (cp >= 1250 && cp <= 1258) || [1, 437, 850, 874].includes(cp) : /^(?:Latin1_General|Cyrillic_General|French|Polish)_/i.test(collation);
    if (!utf8 && singleByte) return value.length <= length;
    return fitCharacterValue(value, { length, bytes: true }) === value;
  }
  return fitCharacterValue(value, { length, bytes: false }) === value;
}

function oracleNumberShape(attrs: ColumnAttrs, databaseType?: DatabaseType) {
  // Bounding by NUMBER(p,s) is an Oracle-family rule. Snowflake and Dameng report NUMBER too,
  // and their columns keep the generic defaults below.
  if (databaseType !== "oracle" && databaseType !== "oceanbase-oracle") return null;
  const match = /^\s*number\s*(?:\(\s*(\d+|\*)\s*(?:,\s*(-?\d+)\s*)?\))?\s*$/i.exec(attrs.dataType);
  if (!match) return null;
  const precision = attrs.numericPrecision || Number(match[1]);
  if (!Number.isInteger(precision) || precision < 1 || precision > 38) return null;
  const scale = attrs.numericScale ?? Number(match[2] ?? 0);
  return Number.isInteger(scale) && scale >= -84 && scale <= 127 ? { precision, scale } : null;
}

function constrainOracleNumber(params: GeneratorParams, { precision, scale }: { precision: number; scale: number }): GeneratorParams {
  // Bound the random range, not the sampled value: clipping samples to 9
  // would make almost every value from an old 0..127 profile the same.
  const decimals = params.numberType === "integer" ? 0 : Math.max(0, Math.min(100, scale, params.decimalPlaces ?? scale));
  // Keep wide integer bounds exact. For fractions stay below the next power
  // of ten even when JS would round a long run of nines up to it.
  const integerDigits = precision - scale;
  const digits = Math.min(integerDigits + decimals, 15);
  let limit: number | bigint = 0;
  if (decimals === 0 && integerDigits > 0) {
    limit = BigInt("9".repeat(Math.min(precision, integerDigits)) + "0".repeat(Math.max(0, -scale)));
  } else if (digits > 0) {
    limit = Number(`${"9".repeat(digits)}e${integerDigits - digits}`);
  }
  const bound = (input: number | string | undefined, fallback: number) => {
    const parsed = parseNumericInput(input);
    const n = parsed?.value ?? fallback;
    if (n >= -limit && n <= limit) return parsed ? input : fallback;
    const capped = n < 0 ? -limit : limit;
    return typeof capped === "bigint" && !Number.isSafeInteger(Number(capped)) ? String(capped) : Number(capped);
  };
  return {
    ...params,
    min: bound(params.min, 0),
    max: bound(params.max, 1000),
    numberType: decimals > 0 ? "decimal" : "integer",
    decimalPlaces: decimals > 0 ? decimals : undefined,
  };
}

/// Generators that already produce a distinct value per row, so an extra
/// uniqueness check would only burn attempts without changing the result.
const INHERENTLY_UNIQUE_GENERATORS = new Set(["sequence", "uuid"]);

export function isUniqueGeneratedColumn(column: ColumnGenerateConfig): boolean {
  return !!(column.uniqueConstraint || column.isPrimaryKey || column.generatorParams?.unique || INHERENTLY_UNIQUE_GENERATORS.has(column.generatorKey ?? ""));
}

/**
 * Resolve the default parameters for one column.
 *
 * Columns covered by a single-column unique constraint (PRIMARY KEY or UNIQUE
 * index) must not receive duplicated values: a multi-row INSERT that repeats a
 * value is rejected by the server, so the whole batch is lost behind an opaque
 * "Statement N failed" error (#5958). Turn the per-column uniqueness
 * bookkeeping on by default for those columns; users can still clear the
 * "唯一" checkbox when they want raw random values.
 *
 * `sequence` / `uuid` already emit a distinct value per row, so the extra
 * bookkeeping stays off for them.
 */
export function defaultGeneratorParams(_columnName: string, attrs: ColumnAttrs, generatorKey: string, databaseType?: DatabaseType): GeneratorParams {
  const params = buildDefaultGeneratorParams(_columnName, attrs, generatorKey, databaseType);
  if (attrs.uniqueConstraint && !INHERENTLY_UNIQUE_GENERATORS.has(generatorKey)) params.unique = true;
  return params;
}

function buildDefaultGeneratorParams(_columnName: string, attrs: ColumnAttrs, generatorKey: string, databaseType?: DatabaseType): GeneratorParams {
  const params: GeneratorParams = {};
  const type = attrs.dataType.toLowerCase();
  const precision = attrs.numericPrecision ?? null;
  const scale = attrs.numericScale ?? null;
  const charLen = characterLimit(attrs, databaseType)?.length ?? attrs.characterMaximumLength ?? null;
  if (!attrs.isAutoIncrement && generatedDefaultValue(attrs.columnDefault, attrs.dataType) !== undefined) {
    params.includeDefault = false;
    params.defaultPercent = 100;
  }

  if (generatorKey === "sequence") {
    params.startValue = 1;
    params.increment = 1;
    return params;
  }

  if (generatorKey === "number") {
    const shape = oracleNumberShape(attrs, databaseType);
    if (shape) return constrainOracleNumber({ ...params, min: 0, max: 999999 }, shape);
    const isDecimal = type.includes("decimal") || type.includes("numeric") || type.includes("float") || type.includes("double") || type === "real";
    const col = _columnName.toLowerCase();
    const isAmount = /price|amount|total|cost|fee|balance|salary|income|revenue|tax|discount|money|payment|price/i.test(col);
    const isBigAmount = /salary|income|revenue|balance|total/i.test(col);
    const isPrice = /price|fee|cost|payment|amount|discount/i.test(col);
    const isPercent = /percent|percentage|pct|rate|score|rating|progress/i.test(col);

    if (isDecimal) {
      params.numberType = "decimal";
      params.decimalPlaces = scale ?? 2;
      if (isPercent) {
        params.min = 0;
        params.max = 100;
      } else if (isBigAmount) {
        params.min = 100;
        params.max = 999999;
      } else if (isPrice) {
        params.min = 1;
        params.max = 9999.99;
      } else {
        const effectivePrecision = precision ?? 10;
        const intDigits = Math.max(1, effectivePrecision - (scale ?? 0));
        const maxVal = Math.pow(10, intDigits) - 1;
        params.min = 0;
        params.max = Math.max(1, Math.min(maxVal, 999999));
      }
    } else {
      params.numberType = "integer";
      if (type.includes("tinyint") || (precision !== null && precision <= 3)) {
        params.min = 0;
        params.max = 127;
      } else if (type === "smallint" || (precision !== null && precision <= 5)) {
        params.min = 0;
        params.max = 32767;
      } else if (type === "bigint" || (precision !== null && precision >= 19)) {
        params.min = 1;
        params.max = 999999;
      } else if (isPercent) {
        params.min = 0;
        params.max = 100;
      } else if (isAmount) {
        params.min = 1;
        params.max = 999999;
      } else {
        params.min = 1;
        params.max = precision ? Math.min(Math.pow(10, Math.min(precision, 6)) - 1, 999999) : 1000;
      }
    }
    return params;
  }

  if (generatorKey === "text") {
    const col = _columnName.toLowerCase();
    if (/^password|^pwd|password$|pwd$/.test(col)) {
      params.textFormat = "bcrypt";
      params.minLength = 60;
      params.maxLength = 60;
      return params;
    }
    if (/token/.test(col)) {
      params.textFormat = "hex";
      params.minLength = 32;
      params.maxLength = 32;
      return params;
    }
    if (/^hash|hash$/.test(col)) {
      params.textFormat = "hex";
      params.minLength = 64;
      params.maxLength = 64;
      return params;
    }
    if (/secret|api[_-]?key/.test(col)) {
      params.textFormat = "alphanumeric";
      params.minLength = 32;
      params.maxLength = 32;
      return params;
    }
    if (/^version|version$|^ver$/i.test(_columnName)) {
      params.textFormat = "version";
      params.minLength = 3;
      params.maxLength = 10;
      return params;
    }
    if (/language|^locale$/i.test(_columnName)) {
      params.textFormat = "language";
      params.minLength = 5;
      params.maxLength = 5;
      return params;
    }
    if (/currency/i.test(_columnName)) {
      params.textFormat = "currency";
      params.minLength = 3;
      params.maxLength = 3;
      return params;
    }
    if (/slug|permalink|alias/i.test(_columnName)) {
      params.textFormat = "slug";
      params.minLength = 8;
      params.maxLength = 40;
      return params;
    }
    if (/tag|keyword|labels/i.test(_columnName)) {
      params.textFormat = "tag_list";
      params.minLength = 3;
      params.maxLength = 30;
      return params;
    }
    if (/level|tier|stage|phase/i.test(_columnName)) {
      params.textFormat = "level";
      params.minLength = 4;
      params.maxLength = 15;
      return params;
    }
    if (/channel|source|platform/i.test(_columnName)) {
      params.textFormat = "channel";
      params.minLength = 3;
      params.maxLength = 20;
      return params;
    }
    const baseType = normalizeColumnDataType(type);
    if (attrs.isPrimaryKey && (baseType.includes("char") || baseType.includes("text") || baseType === "clob")) {
      const typeLength = Number(/\(\s*(\d+)(?:\s+(?:char|byte))?\s*\)/.exec(type)?.[1]);
      const declaredLength = charLen && charLen > 0 ? charLen : typeLength;
      const length = declaredLength > 0 ? Math.min(declaredLength, 32) : 32;
      params.textFormat = "hex";
      params.minLength = length;
      params.maxLength = length;
      return params;
    }
    if (charLen !== null && charLen > 0) {
      const effectiveLen = Math.min(charLen, 2000);
      if (effectiveLen <= 20) {
        params.minLength = Math.max(1, Math.floor(effectiveLen * 0.6));
        params.maxLength = effectiveLen;
      } else {
        params.minLength = Math.max(10, Math.floor(effectiveLen * 0.3));
        params.maxLength = effectiveLen;
      }
    } else {
      params.minLength = 50;
      params.maxLength = 500;
    }
    return params;
  }

  if (generatorKey === "id_number") {
    if (/passport|护照/.test(_columnName)) {
      params.idTypes = ["passport"];
    } else if (/bank.?card|银行卡|credit.?card/.test(_columnName)) {
      params.idTypes = ["bank_card"];
    } else if (/driver|驾照|驾驶证/.test(_columnName)) {
      params.idTypes = ["drivers_license"];
    } else if (/social.?credit|统一社会|信用.?代码|uscc/.test(_columnName)) {
      params.idTypes = ["uscc"];
    } else if (/hk|macau|港澳|港澳通行/.test(_columnName)) {
      params.idTypes = ["hk_macau_pass"];
    } else if (/taiwan|台湾|台胞/.test(_columnName)) {
      params.idTypes = ["taiwan_pass"];
    } else {
      params.idTypes = ["id_card"];
    }
    return params;
  }

  if (generatorKey === "datetime" || generatorKey === "date") {
    params.start = "2020-01-01";
    params.end = "2030-12-31";
    return params;
  }

  if (generatorKey === "time") {
    params.startTime = "00:00";
    params.endTime = "23:59";
    return params;
  }

  if (generatorKey === "uuid") {
    params.uuidHyphens = true;
    return params;
  }

  if (generatorKey === "enum") {
    const normalizedType = normalizeColumnDataType(attrs.dataType);
    const shape = oracleNumberShape(attrs, databaseType);
    if (shape && shape.scale >= shape.precision) {
      params.values = `0\n${10 ** -shape.scale}`;
      return params;
    }
    const isNum =
      normalizedType === "number" ||
      normalizedType.includes("int") ||
      normalizedType.includes("bool") ||
      /^bit\b/.test(normalizedType) ||
      normalizedType.includes("decimal") ||
      normalizedType.includes("numeric") ||
      normalizedType.includes("float") ||
      normalizedType.includes("double") ||
      normalizedType === "real";
    const isBoolType = isBooleanColumnType(attrs.dataType);
    const isBoolName = /^(is|has|had|can|did|enable|disable|allow|use|visible|deleted|active|flag)[_-]?/i.test(_columnName);
    if (isBoolType || (isNum && isBoolName)) {
      params.values = "0\n1";
    } else if (isNum) {
      params.values = "0\n1\n2";
    } else {
      params.values = "A\nB\nC\nD\nE";
    }
    return params;
  }

  if (generatorKey === "bitmask") {
    const shape = bitColumnShape(attrs.dataType);
    params.bitWidth = shape?.width ?? 8;
    params.bitVarying = shape?.varying ?? false;
    return params;
  }

  // --- 其他生成器的默认参数（确保保存/加载配置时所有参数都被覆盖） ---
  if (generatorKey === "full_name") {
    params.nameFormat = "full";
    params.languages = ["en"];
    return params;
  }
  if (
    generatorKey === "gender" ||
    generatorKey === "title" ||
    generatorKey === "marital_status" ||
    generatorKey === "job_title" ||
    generatorKey === "company_name" ||
    generatorKey === "department" ||
    generatorKey === "industry" ||
    generatorKey === "product_category" ||
    generatorKey === "color" ||
    generatorKey === "size"
  ) {
    params.languages = ["en"];
    return params;
  }
  if (generatorKey === "social_id") {
    return params;
  }
  if (generatorKey === "phone") {
    params.phoneFormat = "domestic";
    params.phoneSeparator = true;
    params.phoneRegions = ["us"];
    if (charLen !== null && charLen > 0) params.maxLength = Math.min(charLen, 2000);
    return params;
  }
  if (generatorKey === "email") {
    params.emailDomains = "gmail.com\nyahoo.com\noutlook.com\nexample.com\ntest.org";
    return params;
  }
  if (generatorKey === "payment_method") {
    params.values = "Credit Card\nPayPal\nApple Pay\nGoogle Pay\nBank Transfer\nCash\nCryptocurrency";
    return params;
  }
  if (generatorKey === "credit_card_type" || generatorKey === "credit_card_number") {
    params.cardTypes = ["visa", "mastercard"];
    return params;
  }
  if (generatorKey === "credit_card_date") {
    params.ccDateFormat = "MM/YY";
    params.ccYearOffsetMin = 0;
    params.ccYearOffsetMax = 5;
    return params;
  }
  if (generatorKey === "address") {
    params.addressType = "line1";
    params.regions = ["us"];
    return params;
  }
  if (generatorKey === "city") {
    params.regions = ["us"];
    params.languages = ["en"];
    return params;
  }
  if (generatorKey === "region") {
    params.regionFormat = "name";
    params.regionLang = "en";
    params.textTransform = "none";
    return params;
  }
  if (generatorKey === "product_name") {
    params.productKeywords = "Premium\nBasic\nUltra\nStandard\nPro\nWidget\nGadget\nTool\nDevice\nKit\nPack\nBundle\nEdition\nPlus\nMax\nMini\nLite\nCore\nSelect\nAdvanced\nSmart";
    return params;
  }
  if (generatorKey === "weight_unit") {
    params.values = "g\nkg\nlb\noz\nt\nmg\nct";
    return params;
  }
  if (generatorKey === "barcode") {
    params.barcodeTypes = ["ean13"];
    return params;
  }
  if (generatorKey === "sku") {
    params.pattern = "([A-F]{2}[-]){2}([0-9]{4}[-])([A-Z])";
    return params;
  }
  if (generatorKey === "ip_address") {
    params.ipType = "ipv4";
    return params;
  }
  if (generatorKey === "mac_address") {
    return params;
  }
  if (generatorKey === "file_path") {
    params.pathTypes = ["linux"];
    params.includeFileName = true;
    params.extensionCategory = "image";
    return params;
  }
  if (generatorKey === "file_name") {
    params.includeExtension = true;
    params.extensionCategory = "image";
    return params;
  }
  if (generatorKey === "file_extension") {
    params.extensionCategory = "image";
    return params;
  }
  if (generatorKey === "url") {
    params.urlSubdomains = "auth.\ndrive.\nimage.\nwww.\napi.\nmail.\nshop.\nblog.";
    params.urlTlds = ".biz\n.co.jp\n.com\n.cn\n.org\n.net\n.io\n.dev\n.xyz";
    return params;
  }
  if (generatorKey === "hostname") {
    return params;
  }
  if (generatorKey === "foreign_key") {
    params.fkSchema = "";
    params.fkTable = "";
    params.fkField = "";
    params.fkMode = "random";
    params.min = 1;
    params.max = 500;
    return params;
  }
  if (generatorKey === "image") {
    params.imageMode = "generate";
    params.imageWidth = 200;
    params.imageHeight = 200;
    params.imageFormat = "JPEG";
    params.folderPath = "";
    params.fileExtensions = "";
    return params;
  }
  if (generatorKey === "regex") {
    params.pattern = "";
    params.rawPattern = false;
    return params;
  }

  return params;
}

export function getGeneratorCategoryAndLabel(key: string): { category: string; categoryLabel: string; label: string } {
  const genKey = key.startsWith("general/") ? key.slice(8) : key;
  for (const cat of GeneratorHierarchy) {
    const child = cat.children?.find((c) => c.key === genKey);
    if (child) return { category: cat.key, categoryLabel: cat.label, label: child.label };
  }
  return { category: "general", categoryLabel: "通用", label: key };
}

type NumericInput = { readonly integer: true; readonly value: bigint } | { readonly integer: false; readonly value: number };

const MAX_EXACT_NUMERIC_INPUT_DIGITS = 10000;

function parseExactDecimalInteger(text: string): bigint | undefined {
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) return undefined;
  const [, sign, integerPart = "", fractionPart = "", leadingFraction = "", exponentText] = match;
  const fractional = integerPart ? fractionPart : leadingFraction;
  const digits = `${integerPart}${fractional}`.replace(/^0+/, "");
  if (!digits) return 0n;
  const exponent = exponentText ? Number(exponentText) : 0;
  if (!Number.isSafeInteger(exponent)) return undefined;
  const shift = exponent - fractional.length;
  let integerDigits: string;
  if (shift >= 0) {
    if (digits.length + shift > MAX_EXACT_NUMERIC_INPUT_DIGITS) return undefined;
    integerDigits = digits + "0".repeat(shift);
  } else {
    const fractionalZeros = -shift;
    if (fractionalZeros >= digits.length || !/^0+$/.test(digits.slice(-fractionalZeros))) return undefined;
    integerDigits = digits.slice(0, -fractionalZeros);
  }
  const value = BigInt(integerDigits);
  return sign === "-" ? -value : value;
}

function parseNumericInput(value: number | string | undefined): NumericInput | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    if (Number.isInteger(value)) return { integer: true, value: BigInt(value) };
    return { integer: false, value };
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return undefined;
  const exactInteger = parseExactDecimalInteger(trimmed);
  if (exactInteger !== undefined) return { integer: true, value: exactInteger };
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric)) return undefined;
  return { integer: false, value: numeric };
}

function numericInputAsNumber(parsed: NumericInput): number {
  return parsed.integer ? Number(parsed.value) : parsed.value;
}

export function numericInputValueAsNumber(value: number | string | undefined, fallback: number): number {
  const parsed = parseNumericInput(value);
  return parsed === undefined ? fallback : numericInputAsNumber(parsed);
}

function positiveModulo(value: bigint, divisor: bigint): bigint {
  return ((value % divisor) + divisor) % divisor;
}

function generatedIntegerValue(value: bigint): number | bigint {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

/** Returns the next exact integer sequence start for an integer query value. */
export function nextIntegerSequenceStart(value: unknown): number | string {
  let next: bigint | undefined;
  if (typeof value === "bigint") next = value + 1n;
  else if (typeof value === "number" && Number.isSafeInteger(value)) next = BigInt(value) + 1n;
  else if (typeof value === "string") {
    const integer = parseExactDecimalInteger(value.trim());
    if (integer !== undefined) next = integer + 1n;
  }
  if (next === undefined) return 1;
  return next >= BigInt(Number.MIN_SAFE_INTEGER) && next <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(next) : next.toString();
}

function randomBigIntBelow(limit: bigint): bigint {
  const bits = limit.toString(2).length;
  const firstBits = bits % 30 || 30;
  while (true) {
    let value = BigInt(Math.floor(Math.random() * 2 ** firstBits));
    for (let remaining = bits - firstBits; remaining > 0; remaining -= 30) {
      value = (value << 30n) + BigInt(Math.floor(Math.random() * 2 ** 30));
    }
    if (value < limit) return value;
  }
}

/** Generates a uniformly distributed integer, keeping arbitrarily large integer bounds exact. */
export function generateRandomInteger(minimumInput: number | string | undefined, maximumInput: number | string | undefined): number | bigint {
  const minimum = parseNumericInput(minimumInput) ?? { integer: true as const, value: 1n };
  const maximum = parseNumericInput(maximumInput) ?? { integer: true as const, value: 1000n };
  if (minimum.integer && maximum.integer) {
    const minValue = minimum.value;
    const maxValue = maximum.value;
    if (minValue >= BigInt(Number.MIN_SAFE_INTEGER) && maxValue <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return randInt(Number(minValue), Number(maxValue));
    }
    const range = maxValue - minValue + 1n;
    if (range <= 0n) return generatedIntegerValue(minValue);
    return generatedIntegerValue(minValue + randomBigIntBelow(range));
  }
  return randInt(numericInputAsNumber(minimum), numericInputAsNumber(maximum));
}

/** Generates a decimal using the same numeric-input normalization as integer generation. */
export function generateRandomDecimal(minimumInput: number | string | undefined, maximumInput: number | string | undefined, decimals: number): number {
  return randDecimal(numericInputValueAsNumber(minimumInput, 1), numericInputValueAsNumber(maximumInput, 1000), decimals);
}

/** Calculates a sequence value exactly for integer inputs while preserving decimal-sequence compatibility. */
export function generateSequenceValue(rowIndex: number, params?: GeneratorParams): number | bigint {
  const start = parseNumericInput(params?.startValue) ?? { integer: true as const, value: 1n };
  const increment = parseNumericInput(params?.increment) ?? { integer: true as const, value: 1n };
  const minimum = parseNumericInput(params?.sequenceMin);
  const maximum = parseNumericInput(params?.sequenceMax);
  const exactInteger = [start, increment, minimum, maximum].every((value) => value === undefined || value.integer);

  if (!exactInteger) {
    const startNumber = numericInputAsNumber(start);
    const incrementNumber = numericInputAsNumber(increment);
    let value = startNumber + rowIndex * incrementNumber;
    if (minimum !== undefined && maximum !== undefined && params?.sequenceCycle) {
      const minNumber = numericInputAsNumber(minimum);
      const maxNumber = numericInputAsNumber(maximum);
      const range = maxNumber - minNumber + 1;
      value = minNumber + ((((value - minNumber) % range) + range) % range);
    } else if (minimum !== undefined && value < numericInputAsNumber(minimum)) {
      value = numericInputAsNumber(minimum);
    } else if (maximum !== undefined && value > numericInputAsNumber(maximum)) {
      value = numericInputAsNumber(maximum);
    }
    return value;
  }

  let value = start.value as bigint;
  value += BigInt(rowIndex) * (increment.value as bigint);
  const minValue = minimum?.value as bigint | undefined;
  const maxValue = maximum?.value as bigint | undefined;
  if (minValue !== undefined && maxValue !== undefined && params?.sequenceCycle && maxValue >= minValue) {
    const range = maxValue - minValue + 1n;
    value = minValue + positiveModulo(value - minValue, range);
  } else if (minValue !== undefined && value < minValue) {
    value = minValue;
  } else if (maxValue !== undefined && value > maxValue) {
    value = maxValue;
  }
  return generatedIntegerValue(value);
}

export function generateValue(columnName: string, dataType: string, generatorKey: string | undefined, rowIndex: number, params?: GeneratorParams, columnDefault?: string | null, databaseType?: DatabaseType): unknown {
  return createColumnGenerator({ columnName, dataType, generatorKey, generatorParams: params, columnDefault }, databaseType)(rowIndex);
}

function enumGeneratorValues(params?: GeneratorParams): string[] {
  const values = (params?.values ?? "")
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length ? values : ["A", "B", "C", "D", "E"];
}

function sampleWithoutReplacement<T>(size: bigint, valueAt: (index: bigint) => T): () => T | undefined {
  // A sparse shuffle stores only moved indexes, including for BIGINT ranges.
  const swaps = new Map<bigint, bigint>();
  let remaining = size;
  return () => {
    if (remaining <= 0n) return undefined;
    const index = randomBigIntBelow(remaining);
    const value = swaps.get(index) ?? index;
    remaining--;
    if (index !== remaining) swaps.set(index, swaps.get(remaining) ?? remaining);
    swaps.delete(remaining);
    return valueAt(value);
  };
}

function finiteUniqueGenerator(key: string, params: GeneratorParams | undefined, limit: ReturnType<typeof characterLimit>): (() => unknown) | undefined {
  if (key === "enum") {
    const values = [...new Set(enumGeneratorValues(params).map((value) => (limit ? fitCharacterValue(value, limit) : value)))];
    return sampleWithoutReplacement(BigInt(values.length), (index) => values[Number(index)]);
  }
  if (key !== "number" || params?.numberType === "decimal") return undefined;
  const min = parseNumericInput(params?.min ?? 1);
  const max = parseNumericInput(params?.max ?? 1000);
  if (!min?.integer || !max?.integer || min.value > max.value) return undefined;
  return sampleWithoutReplacement(max.value - min.value + 1n, (index) => generatedIntegerValue(min.value + index));
}

// Resolve constraints once per column for both preview and streamed inserts.
// Saved profiles and reset generator settings can predate the current defaults.
function createColumnGenerator(column: Omit<ColumnGenerateConfig, "rowCount">, databaseType?: DatabaseType, withoutReplacement = false) {
  const { columnName, dataType } = column;
  const key = column.generatorKey ?? findGeneratorKey(columnName, dataType);
  const shape = key === "number" ? oracleNumberShape(column, databaseType) : null;
  let params = shape ? constrainOracleNumber(column.generatorParams ?? {}, shape) : column.generatorParams;
  const limit = characterLimit(column, databaseType);
  if (limit && key === "text") {
    const maxLength = Math.min(params?.maxLength ?? 500, limit.length);
    const minLength = Math.min(params?.minLength ?? 50, maxLength);
    // The handful of sample paragraphs share too few prefixes for short unique columns.
    const textFormat = params?.textFormat ?? (params?.unique ? "alphanumeric" : "lorem");
    params = { ...params, minLength, maxLength, textFormat };
  }
  const defaultValue = generatedDefaultValue(column.isAutoIncrement ? null : column.columnDefault, dataType);
  // Keep the existing retry path when the finite domain is exhausted or NULL/default values are mixed in.
  const uniqueValue = withoutReplacement && params?.unique && !params.includeNull && !params.includeDefault ? finiteUniqueGenerator(key, params, limit) : undefined;
  return (rowIndex: number) => {
    if (params?.includeNull && params.nullPercent && Math.random() * 100 < params.nullPercent) return null;
    if (defaultValue !== undefined && params?.includeDefault && Math.random() * 100 < (params.defaultPercent ?? 100)) return defaultValue;
    const value = uniqueValue?.() ?? generateColumnValue(columnName, dataType, key, rowIndex, params);
    return limit && typeof value === "string" ? fitCharacterValue(value, limit) : value;
  };
}

function generateColumnValue(columnName: string, dataType: string, key: string, rowIndex: number, params?: GeneratorParams): unknown {
  if ((key === "date" || key === "datetime") && rowIndex === 0) {
    console.log("[dbx:gen] col=%s key=%s start=%j end=%j allDay=%j", columnName, key, params?.start, params?.end, params?.allDay);
  }

  if (key === "number") {
    const min = params?.min ?? 1;
    const max = params?.max ?? 1000;
    if (params?.numberType === "decimal") {
      return generateRandomDecimal(min, max, params.decimalPlaces ?? 2);
    }
    return generateRandomInteger(min, max);
  }
  if (key === "sequence") {
    return generateSequenceValue(rowIndex, params);
  }
  if (key === "datetime") {
    const start = params?.start ? parseLocalDate(params.start) : new Date("2020-01-01");
    const end = params?.end ? parseLocalDate(params.end) : new Date();
    if (params?.allDay) {
      const [rangeStart, rangeEnd] = ensureRange(start, end);
      const d = new Date(rangeStart.getTime() + Math.random() * (rangeEnd.getTime() - rangeStart.getTime()));
      return `${formatLocalDate(d)} ${generateTimeInRange(params.startTime, params.endTime)}`;
    }
    return randTimestamp(start, end);
  }
  if (key === "date") {
    const start = params?.start ? parseLocalDate(params.start) : new Date("2020-01-01");
    const end = params?.end ? parseLocalDate(params.end) : new Date();
    return randDate(start, end);
  }
  if (key === "time") {
    return params?.allDay ? generateTimeInRange() : generateTimeInRange(params?.startTime, params?.endTime);
  }
  if (key === "enum") {
    return pick(enumGeneratorValues(params));
  }
  if (key === "bitmask") {
    // A fixed `bit(n)` column rejects any value whose length differs from n,
    // while `bit varying(n)` accepts 1..n bits; the width comes from the column
    // declaration, falling back to the parameter panel value (#13014).
    const shape = bitColumnShape(dataType);
    const width = Math.max(1, params?.bitWidth ?? shape?.width ?? 8);
    const varying = params?.bitVarying ?? shape?.varying ?? false;
    const length = varying ? 1 + Math.floor(Math.random() * width) : width;
    return Array.from({ length }, () => (Math.random() < 0.5 ? "0" : "1")).join("");
  }
  if (key === "text") {
    const fmt = params?.textFormat ?? "lorem";
    if (fmt === "bcrypt") {
      const b64chars = "./ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      const b64 = (n: number) => Array.from({ length: n }, () => b64chars[Math.floor(Math.random() * b64chars.length)]).join("");
      return `$2a$10$${b64(22)}${b64(31)}`;
    }
    if (fmt === "hex") {
      const hex = "0123456789abcdef";
      const minLen = params?.minLength ?? 32;
      const maxLen = params?.maxLength ?? 32;
      const len = Math.floor(Math.random() * (maxLen - minLen + 1)) + minLen;
      return Array.from({ length: len }, () => hex[Math.floor(Math.random() * 16)]).join("");
    }
    if (fmt === "alphanumeric") {
      const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      const minLen = params?.minLength ?? 32;
      const maxLen = params?.maxLength ?? 32;
      const len = Math.floor(Math.random() * (maxLen - minLen + 1)) + minLen;
      return Array.from({ length: len }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
    }
    if (fmt === "version") {
      const v = `${randInt(0, 3)}.${randInt(0, 20)}.${randInt(0, 99)}`;
      return Math.random() < 0.3 ? `v${v}` : v;
    }
    if (fmt === "language") {
      const langs = ["en-US", "en-GB", "zh-CN", "zh-TW", "ja-JP", "ko-KR", "fr-FR", "de-DE", "es-ES", "pt-BR", "it-IT", "ru-RU", "ar-SA", "hi-IN", "nl-NL", "pl-PL"];
      return pick(langs);
    }
    if (fmt === "currency") {
      const codes = ["USD", "CNY", "EUR", "JPY", "GBP", "HKD", "SGD", "AUD", "CAD", "CHF", "THB", "TWD", "KRW", "INR", "RUB", "BRL"];
      return pick(codes);
    }
    if (fmt === "slug") {
      const words = ["product", "item", "category", "page", "service", "plan", "feature", "edition", "version", "type", "mode", "option", "setting", "config"];
      const count = randInt(2, 4);
      const parts: string[] = [];
      for (let i = 0; i < count; i++) parts.push(pick(words).toLowerCase());
      return parts.join("-");
    }
    if (fmt === "tag_list") {
      const pool = ["new", "featured", "hot", "sale", "discount", "promo", "vip", "limited", "bestseller", "recommended", "popular", "trending", "special", "exclusive", "premium", "basic"];
      const count = randInt(1, 3);
      const selected = new Set<string>();
      while (selected.size < count) selected.add(pick(pool));
      return Array.from(selected).join(",");
    }
    if (fmt === "level") {
      const tiers = ["basic", "standard", "premium", "enterprise", "professional", "ultimate", "starter", "advanced", "lite", "pro"];
      return pick(tiers);
    }
    if (fmt === "channel") {
      const channels = ["web", "mobile", "api", "desktop", "ios", "android", "mini-program", "wechat", "official", "direct", "partner", "affiliate", "referral", "organic", "email"];
      return pick(channels);
    }
    const texts = [
      "Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua Ut enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat",
      "The quick brown fox jumps over the lazy dog near the bank of the river A gentle breeze carried the scent of wildflowers across the meadow as birds sang melodies from the treetops",
      "In the world of technology change is the only constant Innovations emerge daily reshaping how we live work and communicate with one another across vast distances",
      "科学研究需要坚持不懈的努力和严谨的态度每一个实验每一次观察都是通向真理的重要一步不断积累的知识终将改变世界",
      "数据库管理系统是现代应用的核心支柱从简单的数据存储到复杂的高并发查询它支撑着数以亿计的用户请求",
    ];
    const minLen = params?.minLength ?? 50;
    const maxLen = params?.maxLength ?? 500;
    const len = Math.floor(Math.random() * (maxLen - minLen + 1)) + minLen;
    const base = texts[Math.floor(Math.random() * texts.length)];
    if (base.length >= len) return base.slice(0, len);
    const repeats = Math.ceil(len / base.length) + 1;
    const txt = Array.from({ length: repeats }, () => base).join(" ");
    return txt.slice(0, len);
  }
  if (key === "uuid") {
    const hex = "0123456789abcdef";
    const parts = [8, 4, 4, 4, 12];
    const uuid = parts.map((length) => Array.from({ length }, () => hex[Math.floor(Math.random() * 16)]).join(""));
    return params?.uuidHyphens !== false ? uuid.join("-") : uuid.join("");
  }
  if (key === "foreign_key") {
    return randInt(numericInputValueAsNumber(params?.min, 1), numericInputValueAsNumber(params?.max, 500));
  }
  if (key === "image") return `0x${Array.from({ length: 16 }, () => randInt(0, 255).toString(16).padStart(2, "0")).join("")}`;
  if (key === "regex") {
    const generated = generateRegexValue(params?.pattern, params?.rawPattern);
    if (generated.status === "ok") return generated.value;
  }

  const fn = GeneratorFunctions[key];
  if (fn) return fn(params);

  return generateByType(dataType, rowIndex);
}

function generateByType(type: string, rowIndex: number): unknown {
  const t = normalizeColumnDataType(type);
  if (t.includes("int") || isSerialType(type) || t === "bigint" || t === "smallint" || t === "tinyint") return randInt(1, 1000);
  if (t.includes("decimal") || t.includes("numeric") || t.includes("float") || t.includes("double") || t === "real") return randDecimal(0, 10000, 2);
  if (t.includes("bool")) return Math.random() > 0.5 ? 1 : 0;
  // `datetime` / `timestamp` need a full timestamp; a bare TIME column only
  // accepts a clock time, so it must not reuse the timestamp generator (#12994).
  if (t.includes("timestamp") || t.includes("datetime")) return randTimestamp(new Date("2020-01-01"), new Date("2025-12-31"));
  if (/^time\b/.test(t)) return generateTimeInRange();
  if (t.includes("date")) return randDate(new Date("2020-01-01"), new Date("2025-12-31"));
  return `value_${rowIndex + 1}`;
}

function quoteGeneratedString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function formatOracleTemporalValue(value: string, dataType: string): string | null {
  const type = dataType.toLowerCase();
  const dateTimeMatch = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(value);
  const dateMatch = /^\d{4}-\d{2}-\d{2}$/.test(value);

  if (type.includes("timestamp") && dateTimeMatch) {
    const mask = dateTimeMatch[3] ? "YYYY-MM-DD HH24:MI:SS.FF" : "YYYY-MM-DD HH24:MI:SS";
    return `TO_TIMESTAMP(${quoteGeneratedString(value.replace("T", " "))}, '${mask}')`;
  }
  if (/^date(?:\b|\()/i.test(type)) {
    if (dateTimeMatch) {
      return `TO_DATE(${quoteGeneratedString(value.replace("T", " "))}, 'YYYY-MM-DD HH24:MI:SS')`;
    }
    if (dateMatch) {
      return `TO_DATE(${quoteGeneratedString(value)}, 'YYYY-MM-DD')`;
    }
  }
  return null;
}

export function formatGeneratedValue(value: unknown, databaseType?: DatabaseType, dataType?: string): string {
  if (isGeneratedSqlExpression(value)) return value.sql;
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  const stringValue = String(value);
  const bitLiteral = formatBitStringLiteral(stringValue, databaseType, dataType);
  if (bitLiteral) return bitLiteral;
  if ((databaseType === "oracle" || databaseType === "oceanbase-oracle") && dataType) {
    const temporalValue = formatOracleTemporalValue(stringValue, dataType);
    if (temporalValue) return temporalValue;
  }
  const escapeBackslash = !!databaseType && BACKSLASH_ESCAPE_STRING_DIALECTS.has(databaseType);
  if (isJsonType(dataType)) {
    // MySQL (and MariaDB) reject any non-JSON text in a JSON column, so free
    // text from a string generator must land as a JSON string scalar; values
    // that are already valid JSON pass through untouched.
    const jsonText = isWellFormedJson(stringValue) ? stringValue : JSON.stringify(stringValue);
    // MySQL's lexer consumes backslash escapes inside '...' literals, so the
    // JSON escape sequences must double their backslashes to survive the trip.
    if (escapeBackslash) return quoteGeneratedString(jsonText.replace(/\\/g, "\\\\"));
    return quoteGeneratedString(jsonText);
  }
  // Ordinary edited text (e.g. Windows paths) needs the same backslash handling as JSON.
  return quoteGeneratedString(escapeBackslash ? stringValue.replace(/\\/g, "\\\\") : stringValue);
}

const POSTGRES_BIT_LITERAL_DATABASES = new Set<string>(["postgres", "kingbase", "highgo", "uxdb", "vastbase", "gaussdb", "opengauss", "redshift", "kwdb"]);
const MYSQL_BIT_LITERAL_DATABASES = new Set<string>(["mysql", "doris", "starrocks", "goldendb", "databend", "sundb", "gbase"]);

/**
 * Bit strings need their dialect literal: PostgreSQL reads `B'1010'` and MySQL
 * `b'1010'`, and MySQL rejects a bare `'1010'` for a `BIT(n)` column while
 * PostgreSQL coerces it (#13014). Unknown dialects keep the quoted string so
 * this never emits a literal the target cannot parse.
 */
function formatBitStringLiteral(value: string, databaseType: DatabaseType | undefined, dataType: string | undefined): string | null {
  if (!databaseType || !dataType || !bitColumnShape(dataType) || !/^[01]+$/.test(value)) return null;
  if (POSTGRES_BIT_LITERAL_DATABASES.has(databaseType)) return `B'${value}'`;
  if (MYSQL_BIT_LITERAL_DATABASES.has(databaseType)) return `b'${value}'`;
  return null;
}

function isJsonType(dataType: string | undefined): boolean {
  return !!dataType && dataType.toLowerCase().includes("json");
}

function isWellFormedJson(value: string): boolean {
  // Cheap pre-filter: plain prose (the common case from string generators)
  // can't be JSON, so skip the parse for it.
  if (!/^".*"$/.test(value) && !/^\{.*\}$/.test(value) && !/^\[.*\]$/.test(value) && !/^(true|false|null|-?\d+(\.\d+)?([eE][+-]?\d+)?)$/.test(value)) {
    return false;
  }
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

export function displayGeneratedValue(value: unknown): string {
  if (isGeneratedSqlExpression(value)) return value.display;
  if (value === null || value === undefined) return "NULL";
  return String(value);
}

export interface GenerateResult {
  columns: string[];
  rows: unknown[][];
  sql: string;
  statements: string[];
}

const MAX_UNIQUE_GENERATION_ATTEMPTS = 100;

export class UniqueValueGenerationError extends Error {
  constructor(
    public readonly tableName: string,
    public readonly columnName: string,
    public readonly attempts: number,
  ) {
    super(`Unable to generate a unique value for column "${columnName}" in table "${tableName}" after ${attempts} attempts.`);
    this.name = "UniqueValueGenerationError";
  }
}

function generatedValueIdentity(value: unknown): string {
  if (isGeneratedSqlExpression(value)) return `sql:${value.sql}`;
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number") return `number:${value}`;
  if (typeof value === "bigint") return `bigint:${value}`;
  if (typeof value === "boolean") return `boolean:${value}`;
  if (typeof value === "string") return `string:${value}`;
  return `${typeof value}:${JSON.stringify(value)}`;
}

export function supportsGeneratedMultiRowValues(databaseType?: DatabaseType): boolean {
  return databaseType !== "oracle" && databaseType !== "oceanbase-oracle" && databaseType !== "iris";
}

const ORACLE_INSERT_ALL_BATCH_SIZE = 100;

function buildOracleInsertStatements(targetTable: string, columnList: string, valueRows: string[]): string[] {
  if (valueRows.length === 1) {
    return [`INSERT INTO ${targetTable} (${columnList}) VALUES ${valueRows[0]};`];
  }

  const statements: string[] = [];
  for (let start = 0; start < valueRows.length; start += ORACLE_INSERT_ALL_BATCH_SIZE) {
    const rows = valueRows.slice(start, start + ORACLE_INSERT_ALL_BATCH_SIZE);
    statements.push(["INSERT ALL", ...rows.map((values) => `  INTO ${targetTable} (${columnList}) VALUES ${values}`), "SELECT 1 FROM DUAL;"].join("\n"));
  }
  return statements;
}

function isTdengineStableGenerate(config: TableGenerateConfig, databaseType?: DatabaseType): boolean {
  if (databaseType !== "tdengine") return false;
  const tableType = config.tableType?.trim().toUpperCase();
  return tableType === "STABLE" || tableType === "SUPER TABLE" || tableType === "SUPERTABLE" || (!tableType && config.columns.some((column) => column.isTag));
}

function generateTdengineChildTableName(): string {
  const randomSuffix = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
  return `dbx_gen_${Date.now().toString(36)}_${randomSuffix}`;
}

/**
 * Cross-chunk generation state.
 *
 * Bulk generation is streamed one chunk at a time so the UI never holds the
 * full row set in memory. Anything that must stay coherent across chunks
 * (uniqueness sets, TDengine tag values, the global row index, the TDengine
 * child-table name) therefore has to live outside the chunk function.
 */
export interface TableGenerateChunkState {
  readonly isTdengineStable: boolean;
  readonly shouldAddTbname: boolean;
  readonly tbname: string | null;
  readonly colNames: string[];
  readonly targetTable: string;
  readonly columnList: string;
  readonly insertPrefix: string;
  readonly generators: ((rowIndex: number) => unknown)[];
  readonly uniqueValues: (Set<string> | null)[];
  readonly tagValues: Map<string, unknown>;
  nextIndex: number;
}

export function createTableGenerateState(config: TableGenerateConfig, databaseType?: DatabaseType): TableGenerateChunkState {
  const isTdengineStable = isTdengineStableGenerate(config, databaseType);
  const hasTbnameColumn = config.columns.some((column) => column.columnName.toLowerCase() === "tbname");
  const shouldAddTbname = isTdengineStable && !hasTbnameColumn;
  const colNames = shouldAddTbname ? ["tbname", ...config.columns.map((c) => c.columnName)] : config.columns.map((c) => c.columnName);
  const columnList = colNames.map((column) => quoteTableIdentifier(databaseType, column)).join(", ");
  const targetTable = qualifiedTableName({ databaseType, schema: config.schema, tableName: config.tableName, database: config.database });
  return {
    isTdengineStable,
    shouldAddTbname,
    tbname: shouldAddTbname ? generateTdengineChildTableName() : null,
    colNames,
    targetTable,
    columnList,
    insertPrefix: `INSERT INTO ${targetTable} (${columnList}) VALUES`,
    generators: config.columns.map((column) => createColumnGenerator(column, databaseType, true)),
    uniqueValues: config.columns.map((column) => (column.generatorParams?.unique ? new Set<string>() : null)),
    tagValues: new Map<string, unknown>(),
    nextIndex: 0,
  };
}

/** Generates the next `chunkSize` rows (or whatever remains) and advances `state.nextIndex`. */
export function generateTableRowsChunk(config: TableGenerateConfig, state: TableGenerateChunkState, chunkSize: number, preview?: readonly unknown[][]): unknown[][] {
  const rows: unknown[][] = [];
  if (chunkSize <= 0) return rows;
  const total = Math.max(0, config.rowCount);
  const end = Math.min(total, state.nextIndex + chunkSize);
  for (let i = state.nextIndex; i < end; i++) {
    const row = config.columns.map((col, columnIndex) => {
      // A new streaming session owns its unique generators and TDengine child table.
      // Reuse ordinary preview values by absolute index, even across small batches.
      const sample = preview?.[i];
      if (sample && !state.isTdengineStable && !col.generatorParams?.unique && columnIndex < sample.length) return sample[columnIndex];
      if (state.isTdengineStable && col.isTag && state.tagValues.has(col.columnName)) {
        return state.tagValues.get(col.columnName);
      }
      let value: unknown;
      if (col.generatorParams?.unique) {
        const seen = state.uniqueValues[columnIndex]!;
        let found = false;
        for (let attempt = 0; attempt < MAX_UNIQUE_GENERATION_ATTEMPTS; attempt++) {
          value = state.generators[columnIndex](i);
          const identity = generatedValueIdentity(value);
          if (!seen.has(identity)) {
            seen.add(identity);
            found = true;
            break;
          }
        }
        if (!found) {
          throw new UniqueValueGenerationError(config.tableName, col.columnName, MAX_UNIQUE_GENERATION_ATTEMPTS);
        }
      } else {
        value = state.generators[columnIndex](i);
      }
      if (state.isTdengineStable && col.isTag) {
        state.tagValues.set(col.columnName, value);
      }
      return value;
    });
    rows.push(state.tbname !== null ? [state.tbname, ...row] : row);
  }
  state.nextIndex = end;
  return rows;
}

export function formatGeneratedRowValues(config: TableGenerateConfig, databaseType: DatabaseType | undefined, state: TableGenerateChunkState, row: unknown[]): string {
  const values = row
    .map((value, index) => {
      const configIndex = state.shouldAddTbname ? index - 1 : index;
      return formatGeneratedValue(value, databaseType, configIndex >= 0 ? config.columns[configIndex]?.dataType : undefined);
    })
    .join(", ");
  return `(${values})`;
}

/**
 * Builds the INSERT statements for a batch together with the number of value
 * rows each statement carries.
 *
 * `rowsPerStatement` is aligned index-by-index with `statements`, so a caller
 * that executes the statements can map each returned per-statement result back
 * to the rows it inserted. This is what makes failed-batch accounting possible
 * on backends that report failures inside the result array instead of throwing.
 */
export function generateInsertBatches(databaseType: DatabaseType | undefined, state: TableGenerateChunkState, valueRows: string[], forceSingleRow = false): { statements: string[]; rowsPerStatement: number[] } {
  if (databaseType === "oracle" || databaseType === "oceanbase-oracle") {
    const statements = buildOracleInsertStatements(state.targetTable, state.columnList, valueRows);
    return { statements, rowsPerStatement: oracleRowsPerStatement(valueRows, statements) };
  }
  if (!supportsGeneratedMultiRowValues(databaseType) || forceSingleRow) {
    return { statements: valueRows.map((values) => `${state.insertPrefix} ${values};`), rowsPerStatement: valueRows.map(() => 1) };
  }
  if (valueRows.length === 0) return { statements: [], rowsPerStatement: [] };
  return { statements: [`${state.insertPrefix}\n${valueRows.join(",\n")};`], rowsPerStatement: [valueRows.length] };
}

/**
 * Oracle batches INSERT ALL statements `ORACLE_INSERT_ALL_BATCH_SIZE` rows at a
 * time, so the per-statement row counts have to mirror that chunking.
 */
function oracleRowsPerStatement(valueRows: string[], statements: string[]): number[] {
  if (statements.length === 0) return [];
  // A single value row is emitted as a plain VALUES statement, not INSERT ALL.
  if (valueRows.length === 1) return [1];
  const counts: number[] = [];
  for (let remaining = valueRows.length; remaining > 0; remaining -= ORACLE_INSERT_ALL_BATCH_SIZE) {
    counts.push(Math.min(ORACLE_INSERT_ALL_BATCH_SIZE, remaining));
  }
  return counts;
}

export function buildGenerateInsertStatements(databaseType: DatabaseType | undefined, state: TableGenerateChunkState, valueRows: string[], forceSingleRow = false): string[] {
  return generateInsertBatches(databaseType, state, valueRows, forceSingleRow).statements;
}

/**
 * Splits formatted value rows into statement groups that stay within a byte budget.
 *
 * Servers reject statements larger than `max_allowed_packet`, so an oversized
 * multi-row INSERT has to be cut into several statements before it is sent.
 * Splitting happens after generation (never by rewinding the generator state)
 * so uniqueness bookkeeping stays intact.
 */
export function splitValueRowsByByteBudget(state: TableGenerateChunkState, valueRows: string[], maxBytes: number): string[][] {
  if (maxBytes <= 0) return valueRows.length > 0 ? [valueRows] : [];
  const groups: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const values of valueRows) {
    const bytes = values.length + state.insertPrefix.length + 4;
    if (current.length > 0 && currentBytes + bytes > maxBytes) {
      groups.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(values);
    currentBytes += bytes;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

export function generateTableData(config: TableGenerateConfig, databaseType?: DatabaseType): GenerateResult {
  const state = createTableGenerateState(config, databaseType);
  const rows = generateTableRowsChunk(config, state, config.rowCount);
  return formatGeneratedPreview(config, databaseType, rows, state);
}

export function formatGeneratedPreview(config: TableGenerateConfig, databaseType: DatabaseType | undefined, rows: unknown[][], state = createTableGenerateState(config, databaseType)): GenerateResult {
  const valueRows = rows.map((row) => formatGeneratedRowValues(config, databaseType, state, row));
  const statements = buildGenerateInsertStatements(databaseType, state, valueRows);
  return { columns: state.colNames, rows, sql: statements.join("\n"), statements };
}
