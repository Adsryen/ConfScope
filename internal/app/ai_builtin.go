package app

import aibuiltin "confscope/ai"

// AIGetBuiltinCatalog 返回内置 AI 资产清单（提示词、Skill、当前权限可用工具）。
// 该绑定只读内置资源，不读取或修改用户数据。
func (a *App) AIGetBuiltinCatalog(permission string) (aibuiltin.Catalog, error) {
	return aibuiltin.CatalogFor(permission)
}
