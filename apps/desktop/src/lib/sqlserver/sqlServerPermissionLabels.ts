/** Chinese names as SSMS shows them: [zh-CN, zh-TW]. Anything else keeps the name SQL Server uses. */
type ChineseLabel = readonly [string, string];

const PERMISSIONS: Record<string, ChineseLabel> = {
  ALTER: ["更改", "更改"],
  "ALTER ANY APPLICATION ROLE": ["更改任意应用程序角色", "更改任何應用程式角色"],
  "ALTER ANY ASSEMBLY": ["更改任意程序集", "更改任何組件"],
  "ALTER ANY DATASPACE": ["更改任意数据空间", "更改任何資料空間"],
  "ALTER ANY ROLE": ["更改任意角色", "更改任何角色"],
  "ALTER ANY SCHEMA": ["更改任意架构", "更改任何結構描述"],
  "ALTER ANY USER": ["更改任意用户", "更改任何使用者"],
  AUTHENTICATE: ["身份验证", "驗證"],
  "BACKUP DATABASE": ["备份数据库", "備份資料庫"],
  "BACKUP LOG": ["备份日志", "備份記錄"],
  CHECKPOINT: ["检查点", "檢查點"],
  CONNECT: ["连接", "連接"],
  "CONNECT REPLICATION": ["连接复制", "連接複寫"],
  CONTROL: ["控制", "控制"],
  "CREATE FUNCTION": ["创建函数", "建立函數"],
  "CREATE PROCEDURE": ["创建过程", "建立程序"],
  "CREATE ROLE": ["创建角色", "建立角色"],
  "CREATE SCHEMA": ["创建架构", "建立結構描述"],
  "CREATE SEQUENCE": ["创建序列", "建立序列"],
  "CREATE SYNONYM": ["创建同义词", "建立同義字"],
  "CREATE TABLE": ["创建表", "建立資料表"],
  "CREATE TYPE": ["创建类型", "建立類型"],
  "CREATE VIEW": ["创建视图", "建立檢視"],
  DELETE: ["删除", "刪除"],
  EXECUTE: ["执行", "執行"],
  IMPERSONATE: ["模拟", "模擬"],
  INSERT: ["插入", "插入"],
  RECEIVE: ["接收", "接收"],
  REFERENCES: ["引用", "參考"],
  SELECT: ["选择", "選取"],
  SEND: ["发送", "傳送"],
  SHOWPLAN: ["显示计划", "顯示計畫"],
  "TAKE OWNERSHIP": ["接管所有权", "取得擁有權"],
  UNMASK: ["取消屏蔽", "取消遮罩"],
  UPDATE: ["更新", "更新"],
  "VIEW CHANGE TRACKING": ["查看更改跟踪", "檢視變更追蹤"],
  "VIEW DATABASE STATE": ["查看数据库状态", "檢視資料庫狀態"],
  "VIEW DEFINITION": ["查看定义", "檢視定義"],
};

const TYPES: Record<string, ChineseLabel> = {
  APPLICATION_ROLE: ["应用程序角色", "應用程式角色"],
  ASSEMBLY: ["程序集", "組件"],
  ASYMMETRIC_KEY: ["非对称密钥", "非對稱金鑰"],
  CERTIFICATE: ["证书", "憑證"],
  CLR_SCALAR_FUNCTION: ["CLR 标量函数", "CLR 純量函數"],
  CLR_STORED_PROCEDURE: ["CLR 存储过程", "CLR 預存程序"],
  CLR_TABLE_VALUED_FUNCTION: ["CLR 表值函数", "CLR 資料表值函數"],
  DATABASE: ["数据库", "資料庫"],
  DATABASE_ROLE: ["数据库角色", "資料庫角色"],
  EXTENDED_STORED_PROCEDURE: ["扩展存储过程", "擴充預存程序"],
  FULLTEXT_CATALOG: ["全文目录", "全文檢索目錄"],
  MESSAGE_TYPE: ["消息类型", "訊息類型"],
  REMOTE_SERVICE_BINDING: ["远程服务绑定", "遠端服務繫結"],
  ROUTE: ["路由", "路由"],
  SCHEMA: ["架构", "結構描述"],
  SEQUENCE_OBJECT: ["序列", "序列"],
  SERVICE: ["服务", "服務"],
  SERVICE_CONTRACT: ["服务约定", "服務合約"],
  SERVICE_QUEUE: ["服务队列", "服務佇列"],
  SQL_INLINE_TABLE_VALUED_FUNCTION: ["内联表值函数", "內嵌資料表值函數"],
  SQL_SCALAR_FUNCTION: ["标量函数", "純量函數"],
  SQL_STORED_PROCEDURE: ["存储过程", "預存程序"],
  SQL_TABLE_VALUED_FUNCTION: ["表值函数", "資料表值函數"],
  SQL_USER: ["SQL 用户", "SQL 使用者"],
  SYMMETRIC_KEYS: ["对称密钥", "對稱金鑰"],
  SYNONYM: ["同义词", "同義字"],
  SYSTEM_TABLE: ["系统表", "系統資料表"],
  TYPE: ["类型", "類型"],
  USER_TABLE: ["表", "資料表"],
  VIEW: ["视图", "檢視"],
  WINDOWS_GROUP: ["Windows 组", "Windows 群組"],
  WINDOWS_USER: ["Windows 用户", "Windows 使用者"],
  XML_SCHEMA_COLLECTION: ["XML 架构集合", "XML 結構描述集合"],
};

function chinese(labels: Record<string, ChineseLabel>, name: string, locale: string): string | undefined {
  const label = Object.prototype.hasOwnProperty.call(labels, name) ? labels[name] : undefined;
  return locale === "zh-CN" ? label?.[0] : locale === "zh-TW" ? label?.[1] : undefined;
}

export function sqlServerPermissionLabel(permission: string, locale: string): string {
  return chinese(PERMISSIONS, permission, locale) ?? permission;
}

export function sqlServerSecurableTypeLabel(type: string, locale: string): string {
  return chinese(TYPES, type, locale) ?? type.replace(/_/g, " ");
}
