package main

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// OCI（thick）连接的 DSN 构造。
//
// 这里不导入 godror、也没有构建标记：除字符串拼装外没有任何依赖，因此
// thin 构建与 CI 的常规 `go test` 都能覆盖这些规则。真正加载 Oracle
// 客户端的部分在 oci.go（构建标记 oci）。

// buildOCIDSN 把 DBX 传来的连接信息归一成 godror 的连接串。
//
// 采用 godror 的 logfmt 形式（含 `connectString=` 即按参数串解析）：
// 只有 URL 与 logfmt 形式会解析参数，旧式的 `user/pass@connectString` 不会，
// 而我们需要下传 timezone（godror 要求显式声明连接时区，否则取 TIMESTAMP
// WITH LOCAL TIME ZONE 时无法判断换算基准）。取数批量是 per-statement 选项，
// godror 的 DSN 解析器没有 prefetchRows/fetchArraySize 键，不能放进连接串。
//
// 进程级设置仍由 DBX 注入的启动环境提供：Instant Client 目录在 PATH 上，
// TNS_ADMIN 指向 tnsnames.ora 所在目录 —— 两者都在 agent 进程启动时确定，
// 连接建立之后无法更改。
func buildOCIDSN(params connectParams) (string, error) {
	check := params
	check.DriverProfile = "oci"
	if _, _, err := oracleLegacyOptions(check); err != nil {
		return "", err
	}
	target, timeoutApplies := ociConnectTarget(params)
	if target == "" {
		return "", errors.New("OCI connection requires a host with a service name, or a TNS alias")
	}
	if timeoutApplies {
		// godror 的 Ping/Open 只认连接串里的超时，不认 context deadline，
		// 因此（没有自带 Oracle Net 超时的）描述符必须带上用户配置的预算。
		if secs := int(params.effectiveConnectTimeout(0) / time.Second); secs > 0 {
			target = withOCIDescriptorConnectTimeout(target, secs)
		}
	}
	fields := []string{
		"connectString=" + ociLogfmtValue(target),
		"user=" + ociLogfmtValue(params.Username),
		"password=" + ociLogfmtValue(params.Password),
	}
	// 会话时区由客户端（OCI/NLS）确定，显式告知 godror 以本地时区换算，
	// 消除 “SESSIONTIMEZONE 与 SYSTIMESTAMP 不一致” 的告警。
	fields = append(fields, "timezone="+ociLogfmtValue("Local"))
	if params.SysDBA {
		fields = append(fields, "sysdba=1")
	}
	return strings.Join(fields, " "), nil
}

// ociConnectTarget 返回 OCI 连接目标：完整连接描述符或 TNS 别名。
//
// 第二个返回值表示目标是否可以追加 CONNECT_TIMEOUT。TNS 别名做不到
// （别名不能携带 Easy Connect 参数，其超时由 tnsnames.ora/Oracle Net 决定），
// 其余形式：DBX 自建的描述符，以及用户提供的单个 (DESCRIPTION=...) 描述符，
// 都可以在未显式声明 CONNECT_TIMEOUT 时补上用户配置的预算；
// (DESCRIPTION_LIST=...)、带 Easy Connect 参数或已声明超时的描述符保持原样。
//
// 优先使用 DBX 下发的连接串（oci8 或 thin 形式，两种都按同一套规则解析），
// 没有连接串时退回 host + port + 服务名，保证手工构造的连接也能用。
func ociConnectTarget(params connectParams) (string, bool) {
	info := parseOracleJDBCURL(params.ConnectionString)
	switch info.Kind {
	case "descriptor":
		return info.Descriptor, true
	case "tns":
		return info.Database, false
	case "service":
		return ociDescriptor(info.Host, info.Port, "SERVICE_NAME", info.Database), true
	case "sid":
		return ociDescriptor(info.Host, info.Port, "SID", info.Database), true
	}
	host := strings.TrimSpace(params.Host)
	database := strings.TrimSpace(params.Database)
	if host == "" || database == "" {
		return "", false
	}
	port := params.Port
	if port <= 0 {
		port = 1521
	}
	return ociDescriptor(host, port, "SERVICE_NAME", database), true
}

// withOCIDescriptorConnectTimeout 在 DESCRIPTION 层追加 CONNECT_TIMEOUT，
// 等价于 Easy Connect 的 connect_timeout；只处理单个 DESCRIPTION 描述符，
// 已声明该参数或带 Easy Connect 参数的目标保持原样。Oracle Net 允许在
// 参数名与等号周围加空白，因此按语法而非固定字符串识别。
func withOCIDescriptorConnectTimeout(descriptor string, secs int) string {
	trimmed := strings.TrimSpace(descriptor)
	if secs <= 0 || !strings.HasSuffix(trimmed, ")") || !oracleOCIDescriptionPrefixRegexp.MatchString(trimmed) {
		return descriptor
	}
	if oracleOCIConnectTimeoutRegexp.MatchString(trimmed) {
		return descriptor
	}
	return trimmed[:len(trimmed)-1] + fmt.Sprintf("(CONNECT_TIMEOUT=%d)", secs) + ")"
}

var (
	oracleOCIDescriptionPrefixRegexp = regexp.MustCompile(`(?i)^\(\s*DESCRIPTION\s*=`)
	oracleOCIConnectTimeoutRegexp    = regexp.MustCompile(`(?i)\(\s*CONNECT_TIMEOUT\s*=`)
)

func ociDescriptor(host string, port int, key, value string) string {
	return fmt.Sprintf(
		"(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=%s)(PORT=%d))(CONNECT_DATA=(%s=%s)))",
		host, port, key, value,
	)
}

// ociLogfmtValue 按 logfmt 规则给值加引号并转义反斜杠、引号与换行/制表符。
// 只做这些可预测的转义（不用 strconv.Quote 的 \xNN/\uNNNN 形式），
// 因为 godror 侧的解码器只认常见的反斜杠转义。
func ociLogfmtValue(value string) string {
	replacer := strings.NewReplacer(
		`\`, `\\`,
		`"`, `\"`,
		"\n", `\n`,
		"\r", `\r`,
		"\t", `\t`,
	)
	return `"` + replacer.Replace(value) + `"`
}
