///|
/// netcurl —— libcurl 风格的 wasm 网络库（对接 JS 网络代理）
///
/// wasm 侧不直接访问网络，而是通过 host 函数把请求交给
/// JS 的 window.MeilinNetProxy.request(spec) 执行；host 负责
/// 读写 wasm 线性内存中的请求/响应缓冲区。
///
/// 导出 API（libcurl 风格）：
///   curl_easy_init() -> Int32                         创建 easy handle
///   curl_easy_setopt(handle, option, ptr, len) -> Int32  设置选项
///   curl_easy_perform(handle) -> Int32                执行请求
///   curl_easy_getinfo(handle, info, ptr) -> Int32       读取响应
///   curl_easy_cleanup(handle)                         释放 handle
///   curl_easy_strerror(code) -> Bytes                 错误码文本
///   curl_global_init() / curl_global_cleanup()        兼容性占位
///   alloc(n) -> Bytes                                 分配 wasm 内存
///
/// 数据布局：JS 通过 alloc(n) 得到 Bytes 指针 ptr，把 UTF-8 字节写入
/// wasm memory 的 [ptr, ptr+len)，然后以整数 ptr/len 传给 setopt/getinfo。

/// option 常量
pub const CURLOPT_URL : Int32 = 10002
pub const CURLOPT_POSTFIELDS : Int32 = 10015
pub const CURLOPT_HTTPHEADER : Int32 = 10023
pub const CURLOPT_CUSTOMREQUEST : Int32 = 10036
pub const CURLOPT_TIMEOUT_MS : Int32 = 155

/// info 常量
pub const CURLINFO_RESPONSE_CODE : Int32 = 0x200002
pub const CURLINFO_BODY_SIZE : Int32 = 0x300001
pub const CURLINFO_BODY_PTR : Int32 = 0x300002
pub const CURLINFO_EFFECTIVE_URL : Int32 = 0x300003

/// host 函数（JS 网络代理提供）
#unsafe_skip_stub_check
fn host_setopt(handle : Int32, option : Int32, ptr : Int32, len : Int32) -> Int32 = "meilin_netcurl" "meilin_http_setopt"
#unsafe_skip_stub_check
fn host_request(handle : Int32) -> Int32 = "meilin_netcurl" "meilin_http_request"
#unsafe_skip_stub_check
fn host_getinfo(handle : Int32, info : Int32, ptr : Int32) -> Int32 = "meilin_netcurl" "meilin_http_getinfo"
#unsafe_skip_stub_check
fn host_cleanup(handle : Int32) = "meilin_netcurl" "meilin_http_cleanup"
#unsafe_skip_stub_check
fn host_init(handle : Int32) = "meilin_netcurl" "meilin_http_init"

let g_next_handle : Array[Int32] = [1]

#export_name("curl_global_init")
pub fn curl_global_init() -> Int32 { 0 }

#export_name("curl_global_cleanup")
pub fn curl_global_cleanup() -> Unit { () }

#export_name("curl_easy_init")
pub fn curl_easy_init() -> Int32 {
  let h = g_next_handle[0]
  g_next_handle[0] = h + 1
  host_init(h)
  h
}

#export_name("alloc")
pub fn alloc(n : Int32) -> Bytes {
  Bytes::make(n, b'\x00')
}

#export_name("curl_easy_setopt")
pub fn curl_easy_setopt(handle : Int32, option : Int32, ptr : Int32, len : Int32) -> Int32 {
  host_setopt(handle, option, ptr, len)
}

#export_name("curl_easy_perform")
pub fn curl_easy_perform(handle : Int32) -> Int32 {
  host_request(handle)
}

#export_name("curl_easy_getinfo")
pub fn curl_easy_getinfo(handle : Int32, info : Int32, ptr : Int32) -> Int32 {
  host_getinfo(handle, info, ptr)
}

#export_name("curl_easy_cleanup")
pub fn curl_easy_cleanup(handle : Int32) -> Unit {
  host_cleanup(handle)
}

#export_name("curl_easy_reset")
pub fn curl_easy_reset(handle : Int32) -> Int32 {
  host_cleanup(handle)
  0
}

#export_name("curl_easy_strerror")
pub fn curl_easy_strerror(code : Int32) -> Bytes {
  // 返回简短的 CURLE 错误描述（ASCII）
  if code == 0 {
    @utf8.encode("CURLE_OK")
  } else if code == 1 {
    @utf8.encode("CURLE_UNSUPPORTED_PROTOCOL")
  } else if code == 2 {
    @utf8.encode("CURLE_FAILED_INIT")
  } else if code == 6 {
    @utf8.encode("CURLE_COULDNT_RESOLVE_HOST")
  } else if code == 7 {
    @utf8.encode("CURLE_COULDNT_CONNECT")
  } else if code == 28 {
    @utf8.encode("CURLE_OPERATION_TIMEDOUT")
  } else if code == 42 {
    @utf8.encode("CURLE_ABORTED_BY_CALLBACK")
  } else {
    @utf8.encode("CURLE_HTTP_RETURNED_ERROR")
  }
}
