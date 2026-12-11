package nacos

import "strings"

type apiVersion string

const (
	apiV1 apiVersion = "v1"
	// apiV2 是 Nacos 2.x 的「新形态、旧代」：naming 提供了 /v2/ns/*（返回 {code,message,data}），
	// 而配置列表仍只有 v1。服务发现要按这三代分别适配，不能只认 v1/v3。
	apiV2 apiVersion = "v2"
	apiV3 apiVersion = "v3"
)

// parseAPI 将前端传入的版本字符串规整为内部枚举，无法识别时按 v1 处理。
func parseAPI(version string) apiVersion {
	switch {
	case strings.EqualFold(version, string(apiV3)):
		return apiV3
	case strings.EqualFold(version, string(apiV2)):
		return apiV2
	default:
		return apiV1
	}
}
