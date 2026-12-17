///|
/// MoonBit Bing 搜索结果解析器（wasm32）
///
/// 注意：由于 Moonbit wasm 后端限制（不支持 extern "js"、字符串操作受限），
/// HTML 解析建议在 JavaScript 端实现。此文件仅保留导出接口占位。
///
/// 对 JS 暴露的 ABI：
///   parse_bing(html_ptr, len) → 解析 Bing HTML，返回 JSON 字符串指针
///   free(ptr)          → 释放内存

///|
/// 解析 Bing 搜索结果 HTML，返回 JSON 字符串指针
/// 占位实现：实际解析在 JavaScript 端完成
#export_name("parse_bing_results")
pub fn parse_bing_results(ptr : Int32, len : Int32) -> Int64 {
  0
}

/// 释放内存
#export_name("free")
pub fn free(ptr : Int32) -> Unit {
  ()
}
