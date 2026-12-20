///|
/// MoonBit Web Search 插件（wasm32 插件本体）
///
/// 实现完整的搜索插件逻辑（ModSearch 风格引擎链）：
///   引擎 0: Firecrawl keyless（JSON 响应）
///   引擎 1: Keenable keyless（JSON 响应）
///   引擎 2: Local DuckDuckGo HTML（HTML 响应）
/// 包含：工具清单、参数解析、引擎请求构造、响应解析、结果归一化、故障转移状态机。
/// 网络由独立 JS 网络代理执行（public/net-proxy.js）；JS 侧系统插件只做翻译/兼容：
/// 加载 wasm → 读取插件清单注册工具 → 驱动请求/响应往返。
///
/// 暴露给 JS 的 wasm 插件接口（UTF-8，Bytes 返回值 ptr-4 为 Int32 长度）：
///   alloc(n) -> Bytes
///   plugin_manifest() -> Bytes                插件清单（含工具定义）
///   plugin_call_begin(tool, args_json) -> Bytes  开始一次工具调用（返回 http/error 事件）
///   plugin_call_feed(status, body) -> Bytes      喂入网络响应（返回 http/result/error 事件）

const ENGINE_COUNT : Int32 = 3

#export_name("alloc")
pub fn alloc(n : Int32) -> Bytes {
  Bytes::make(n, b'\x00')
}

fn engine_name(engine : Int32) -> String {
  match engine {
    0 => "firecrawl"
    1 => "keenable"
    2 => "local"
    _ => ""
  }
}

///|
fn hex_char(n : Int32) -> Char {
  if n < 10 {
    Char::from_int(48 + n)
  } else {
    Char::from_int(87 + n)
  }
}

///|
fn hex_val(ch : Char) -> Int32 {
  let c = ch.to_int()
  if c >= 48 && c <= 57 {
    c - 48
  } else if c >= 97 && c <= 102 {
    c - 87
  } else if c >= 65 && c <= 70 {
    c - 55
  } else {
    -1
  }
}

///|
fn hex4(s : String, start : Int32) -> Int32 {
  let len = s.length()
  if start + 4 > len {
    return -1
  }
  let mut v : Int32 = 0
  for i = 0; i < 4; i = i + 1 {
    let d = hex_val(s.unsafe_char_at(start + i))
    if d < 0 {
      return -1
    }
    v = v * 16 + d
  }
  v
}

///|
fn find_from(s : String, needle : String, start : Int32) -> Int32 {
  let len = s.length()
  if start >= len {
    return -1
  }
  let sub = s.substring(start=start)
  match sub.find(needle) {
    Some(i) => start + i
    None => -1
  }
}

///|
fn is_ws(ch : Char) -> Bool {
  ch == ' ' || ch == '\n' || ch == '\r' || ch == '\t'
}

///|
fn json_escape(s : String) -> String {
  let sb = StringBuilder()
  for ch in s {
    let code = ch.to_int()
    if ch == '"' {
      sb.write_string("\\\"")
    } else if ch == '\\' {
      sb.write_string("\\\\")
    } else if ch == '\n' {
      sb.write_string("\\n")
    } else if ch == '\r' {
      sb.write_string("\\r")
    } else if ch == '\t' {
      sb.write_string("\\t")
    } else if code < 0x20 {
      sb.write_string("\\u00")
      sb.write_char(hex_char((code >> 4) & 15))
      sb.write_char(hex_char(code & 15))
    } else {
      sb.write_char(ch)
    }
  }
  sb.to_string()
}

///|
fn percent_encode(s : String) -> String {
  let bytes = @utf8.encode(s)
  let sb = StringBuilder()
  let hex = "0123456789ABCDEF"
  let len = bytes.length()
  for i = 0; i < len; i = i + 1 {
    let b = bytes[i]
    let code = b.to_int()
    let unreserved = (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code == 45 || code == 46 || code == 95 || code == 126
    if unreserved {
      sb.write_char(Char::from_int(code))
    } else {
      sb.write_char('%')
      sb.write_char(hex.unsafe_char_at((code >> 4) & 15))
      sb.write_char(hex.unsafe_char_at(code & 15))
    }
  }
  sb.to_string()
}

///|
fn percent_decode(s : String) -> String {
  let input = @utf8.encode(s)
  let out : Array[Byte] = []
  let len = input.length()
  let mut i = 0
  while i < len {
    let b = input[i].to_int()
    if b == 37 && i + 2 < len {
      let hi = hex_val(Char::from_int(input[i + 1].to_int()))
      let lo = hex_val(Char::from_int(input[i + 2].to_int()))
      if hi >= 0 && lo >= 0 {
        out.push(((hi * 16 + lo) & 255).to_byte())
        i = i + 3
        continue
      }
    }
    out.push(input[i])
    i = i + 1
  }
  @utf8.decode_lossy(Bytes::from_array(out[:]))
}

///|
fn html_entity_value(ent : String) -> String? {
  if ent == "amp" {
    return Some("&")
  }
  if ent == "lt" {
    return Some("<")
  }
  if ent == "gt" {
    return Some(">")
  }
  if ent == "quot" {
    return Some("\"")
  }
  if ent == "apos" {
    return Some("'")
  }
  if ent == "nbsp" {
    return Some(" ")
  }
  if ent == "mdash" {
    return Some("—")
  }
  if ent == "ndash" {
    return Some("–")
  }
  if ent.length() > 1 && ent.unsafe_char_at(0) == '#' {
    let mut code : Int32 = -1
    if ent.length() > 2 && (ent.unsafe_char_at(1) == 'x' || ent.unsafe_char_at(1) == 'X') {
      let mut v : Int32 = 0
      let mut ok = true
      for i = 2; i < ent.length(); i = i + 1 {
        let d = hex_val(ent.unsafe_char_at(i))
        if d < 0 {
          ok = false
        } else {
          v = v * 16 + d
        }
      }
      if ok {
        code = v
      }
    } else {
      let mut v : Int32 = 0
      let mut ok = true
      for i = 1; i < ent.length(); i = i + 1 {
        let c = ent.unsafe_char_at(i).to_int()
        if c >= 48 && c <= 57 {
          v = v * 10 + (c - 48)
        } else {
          ok = false
        }
      }
      if ok {
        code = v
      }
    }
    if code >= 0 {
      return Some(Char::from_int(code).to_string())
    }
  }
  None
}

///|
fn html_unescape(s : String) -> String {
  let sb = StringBuilder()
  let len = s.length()
  let mut i = 0
  while i < len {
    let ch = s.unsafe_char_at(i)
    if ch == '&' {
      let mut j = i + 1
      while j < len && j < i + 12 && s.unsafe_char_at(j) != ';' {
        j = j + 1
      }
      if j < len && s.unsafe_char_at(j) == ';' {
        let ent = s.substring(start=i + 1, end=j)
        match html_entity_value(ent) {
          Some(v) => {
            sb.write_string(v)
            i = j + 1
          }
          None => {
            sb.write_char(ch)
            i = i + 1
          }
        }
      } else {
        sb.write_char(ch)
        i = i + 1
      }
    } else {
      sb.write_char(ch)
      i = i + 1
    }
  }
  sb.to_string()
}

///|
fn strip_tags(s : String) -> String {
  let sb = StringBuilder()
  let len = s.length()
  let mut i = 0
  let mut in_tag = false
  while i < len {
    let ch = s.unsafe_char_at(i)
    if ch == '<' {
      in_tag = true
    } else if ch == '>' {
      in_tag = false
    } else if !in_tag {
      sb.write_char(ch)
    }
    i = i + 1
  }
  sb.to_string()
}

///|
fn collapse_ws(s : String) -> String {
  let sb = StringBuilder()
  let mut last_space = false
  for ch in s {
    if ch == ' ' || ch == '\n' || ch == '\t' || ch == '\r' {
      if !last_space {
        sb.write_char(' ')
        last_space = true
      }
    } else {
      sb.write_char(ch)
      last_space = false
    }
  }
  sb.to_string().trim_space().to_string()
}

///|
fn clean_text(s : String) -> String {
  collapse_ws(html_unescape(strip_tags(s)))
}

///|
fn truncate(s : String, max_len : Int32) -> String {
  if s.length() <= max_len {
    s
  } else {
    s.substring(end=max_len)
  }
}

///|
fn host_of(url : String) -> String {
  let idx = find_from(url, "://", 0)
  let start = if idx >= 0 {
    idx + 3
  } else {
    0
  }
  let len = url.length()
  let mut end = start
  while end < len {
    let c = url.unsafe_char_at(end)
    if c == '/' || c == '?' || c == '#' {
      break
    }
    end = end + 1
  }
  url.substring(start=start, end=end)
}

///|
fn build_request(engine : Int32, query : String, count : Int32) -> String {
  let n = if count < 1 {
    1
  } else if count > 20 {
    20
  } else {
    count
  }
  let q = json_escape(query)
  match engine {
    0 => {
      // Firecrawl v2 search（keyless）
      let body = "{\"query\":\"" + q + "\",\"limit\":" + n.to_string() +
        ",\"sources\":[\"web\"],\"timeout\":20000}"
      "{\"engine\":\"firecrawl\",\"method\":\"POST\",\"url\":\"https://api.firecrawl.dev/v2/search\"," +
      "\"headers\":{\"Content-Type\":\"application/json\"},\"body\":\"" +
      json_escape(body) + "\"}"
    }
    1 => {
      // Keenable public search（keyless）
      let body = "{\"query\":\"" + q + "\",\"max_results\":" + n.to_string() +
        ",\"mode\":\"pro\"}"
      "{\"engine\":\"keenable\",\"method\":\"POST\",\"url\":\"https://api.keenable.ai/v1/search/public\"," +
      "\"headers\":{\"Content-Type\":\"application/json\",\"X-Keenable-Title\":\"meilin\"},\"body\":\"" +
      json_escape(body) + "\"}"
    }
    2 => {
      // Local：DuckDuckGo HTML
      let url = "https://html.duckduckgo.com/html/?q=" + percent_encode(query)
      "{\"engine\":\"local\",\"method\":\"GET\",\"url\":\"" + json_escape(url) +
      "\",\"headers\":{\"Accept\":\"text/html\"},\"body\":\"\"}"
    }
    _ => "{}"
  }
}

///|
fn parse_json_string_at(s : String, quote : Int32) -> (String, Int32) {
  let sb = StringBuilder()
  let len = s.length()
  let mut i = quote + 1
  while i < len {
    let ch = s.unsafe_char_at(i)
    if ch == '"' {
      return (sb.to_string(), i + 1)
    }
    if ch == '\\' && i + 1 < len {
      i = i + 1
      let esc = s.unsafe_char_at(i)
      if esc == 'n' {
        sb.write_char('\n')
      } else if esc == 'r' {
        sb.write_char('\r')
      } else if esc == 't' {
        sb.write_char('\t')
      } else if esc == 'b' {
        sb.write_char('\b')
      } else if esc == 'f' {
        sb.write_char('\f')
      } else if esc == 'u' {
        if i + 4 < len {
          let cp = hex4(s, i + 1)
          if cp >= 0 {
            let mut code = cp
            i = i + 4
            if code >= 0xD800 && code <= 0xDBFF && i + 2 < len &&
              s.unsafe_char_at(i + 1) == '\\' && s.unsafe_char_at(i + 2) == 'u' {
              let low = hex4(s, i + 3)
              if low >= 0xDC00 && low <= 0xDFFF {
                code = 0x10000 + ((code - 0xD800) * 0x400) + (low - 0xDC00)
                i = i + 6
              }
            }
            sb.write_char(Char::from_int(code))
          }
        }
      } else {
        sb.write_char(esc)
      }
    } else {
      sb.write_char(ch)
    }
    i = i + 1
  }
  (sb.to_string(), i)
}

///|
fn json_get_string(obj : String, key : String) -> String? {
  let pat = "\"" + key + "\""
  let len = obj.length()
  let mut pos = 0
  while pos < len {
    let idx = find_from(obj, pat, pos)
    if idx < 0 {
      return None
    }
    let mut i = idx + pat.length()
    while i < len && is_ws(obj.unsafe_char_at(i)) {
      i = i + 1
    }
    if i < len && obj.unsafe_char_at(i) == ':' {
      i = i + 1
      while i < len && is_ws(obj.unsafe_char_at(i)) {
        i = i + 1
      }
      if i < len && obj.unsafe_char_at(i) == '"' {
        let (val, _) = parse_json_string_at(obj, i)
        return Some(val)
      }
      return None
    }
    pos = idx + 1
  }
  None
}

///|
fn find_array_bounds(s : String, key : String) -> (Int32, Int32) {
  let pat = "\"" + key + "\""
  let len = s.length()
  let mut pos = 0
  while pos < len {
    let idx = find_from(s, pat, pos)
    if idx < 0 {
      return (-1, -1)
    }
    let mut i = idx + pat.length()
    while i < len && is_ws(s.unsafe_char_at(i)) {
      i = i + 1
    }
    if i < len && s.unsafe_char_at(i) == ':' {
      i = i + 1
      while i < len && is_ws(s.unsafe_char_at(i)) {
        i = i + 1
      }
      if i < len && s.unsafe_char_at(i) == '[' {
        let start = i
        let mut depth : Int32 = 0
        let mut j = i
        let mut in_str = false
        let mut escaped = false
        while j < len {
          let c = s.unsafe_char_at(j)
          if in_str {
            if escaped {
              escaped = false
            } else if c == '\\' {
              escaped = true
            } else if c == '"' {
              in_str = false
            }
          } else if c == '"' {
            in_str = true
          } else if c == '[' {
            depth = depth + 1
          } else if c == ']' {
            depth = depth - 1
            if depth == 0 {
              return (start, j)
            }
          }
          j = j + 1
        }
        return (-1, -1)
      }
    }
    pos = idx + 1
  }
  (-1, -1)
}

///|
fn collect_objects(s : String, start : Int32, end : Int32) -> Array[String] {
  let arr : Array[String] = []
  let mut i = start + 1
  while i < end {
    let c = s.unsafe_char_at(i)
    if c == '{' {
      let mut depth : Int32 = 0
      let mut j = i
      let mut in_str = false
      let mut escaped = false
      let mut done = false
      while j < end && !done {
        let d = s.unsafe_char_at(j)
        if in_str {
          if escaped {
            escaped = false
          } else if d == '\\' {
            escaped = true
          } else if d == '"' {
            in_str = false
          }
        } else if d == '"' {
          in_str = true
        } else if d == '{' {
          depth = depth + 1
        } else if d == '}' {
          depth = depth - 1
          if depth == 0 {
            done = true
          }
        }
        j = j + 1
      }
      arr.push(s.substring(start=i, end=j))
      i = j
    } else {
      i = i + 1
    }
  }
  arr
}

///|
fn get_or_empty(v : String?) -> String {
  match v {
    Some(s) => s
    None => ""
  }
}

///|
fn append_result(sb : StringBuilder, first : Bool, title : String, url : String, snippet : String, engine : String) -> Unit {
  if !first {
    sb.write_string(",")
  }
  sb.write_string("{\"title\":\"" + json_escape(title))
  sb.write_string("\",\"url\":\"" + json_escape(url))
  sb.write_string("\",\"snippet\":\"" + json_escape(truncate(snippet, 500)))
  sb.write_string("\",\"source\":\"" + json_escape(host_of(url)))
  sb.write_string("\",\"engine\":\"" + engine + "\"}")
}

///|
fn parse_json_engine(s : String, key : String, snippet_key : String, engine : String, limit : Int32) -> String {
  let (a, b) = find_array_bounds(s, key)
  if a < 0 {
    return "[]"
  }
  let objs = collect_objects(s, a, b)
  let sb = StringBuilder()
  sb.write_string("[")
  let mut first = true
  let mut count : Int32 = 0
  for obj in objs {
    if count >= limit {
      break
    }
    let url = get_or_empty(json_get_string(obj, "url"))
    if url == "" {
      continue
    }
    let title = get_or_empty(json_get_string(obj, "title"))
    let mut snippet = get_or_empty(json_get_string(obj, snippet_key))
    if snippet == "" {
      snippet = get_or_empty(json_get_string(obj, "description"))
    }
    append_result(sb, first, title, url, snippet, engine)
    first = false
    count = count + 1
  }
  sb.write_string("]")
  sb.to_string()
}

///|
fn extract_attr(tag : String, name : String) -> String {
  let pat = name + "="
  let len = tag.length()
  let mut pos = 0
  while pos < len {
    let idx = find_from(tag, pat, pos)
    if idx < 0 {
      return ""
    }
    let before_ok = idx == 0 || is_ws(tag.unsafe_char_at(idx - 1))
    if before_ok {
      let mut i = idx + pat.length()
      while i < len && is_ws(tag.unsafe_char_at(i)) {
        i = i + 1
      }
      if i < len && (tag.unsafe_char_at(i) == '"' || tag.unsafe_char_at(i) == '\'') {
        let quote = tag.unsafe_char_at(i)
        let start = i + 1
        let mut j = start
        while j < len && tag.unsafe_char_at(j) != quote {
          j = j + 1
        }
        return tag.substring(start=start, end=j)
      }
      let start = i
      while i < len && !is_ws(tag.unsafe_char_at(i)) && tag.unsafe_char_at(i) != '>' {
        i = i + 1
      }
      return tag.substring(start=start, end=i)
    }
    pos = idx + 1
  }
  ""
}

///|
fn normalize_ddg_url(href : String) -> String {
  let h = html_unescape(href)
  let idx = find_from(h, "uddg=", 0)
  if idx >= 0 {
    let start = idx + 5
    let mut end = start
    let len = h.length()
    while end < len && h.unsafe_char_at(end) != '&' {
      end = end + 1
    }
    return percent_decode(h.substring(start=start, end=end))
  }
  if h.length() >= 2 && h.unsafe_char_at(0) == '/' && h.unsafe_char_at(1) == '/' {
    return "https:" + h
  }
  h
}

///|
fn parse_ddg_html(html : String, limit : Int32) -> String {
  let sb = StringBuilder()
  sb.write_string("[")
  let len = html.length()
  let mut pos = 0
  let mut count : Int32 = 0
  let mut first = true
  while count < limit && pos < len {
    let idx = find_from(html, "result__a", pos)
    if idx < 0 {
      break
    }
    // 往回找当前 <a 标签起点
    let prefix = html.substring(end=idx)
    let tag_start = match prefix.rev_find("<a") {
      Some(v) => v
      None => -1
    }
    if tag_start < 0 {
      pos = idx + 1
      continue
    }
    let gt = find_from(html, ">", tag_start)
    if gt < 0 {
      break
    }
    let tag = html.substring(start=tag_start, end=gt + 1)
    let href = extract_attr(tag, "href")
    let close = find_from(html, "</a>", gt)
    if close < 0 {
      break
    }
    let title = clean_text(html.substring(start=gt + 1, end=close))
    // 找当前结果的 snippet
    let mut snippet = ""
    let next_title = find_from(html, "result__a", close + 1)
    let sn_idx = find_from(html, "result__snippet", close)
    if sn_idx >= 0 && (next_title < 0 || sn_idx < next_title) {
      let sn_prefix = html.substring(end=sn_idx)
      let sn_tag_start = match sn_prefix.rev_find("<") {
        Some(v) => v
        None => sn_idx
      }
      let sn_gt = find_from(html, ">", sn_idx)
      if sn_gt >= 0 {
        let sn_tag = html.substring(start=sn_tag_start, end=sn_gt + 1)
        let close_tag = if sn_tag.has_prefix("<a") {
          "</a>"
        } else {
          "</div>"
        }
        let sn_close = find_from(html, close_tag, sn_gt + 1)
        if sn_close < 0 {
          snippet = html.substring(start=sn_gt + 1)
        } else {
          snippet = html.substring(start=sn_gt + 1, end=sn_close)
        }
      }
    }
    let url = normalize_ddg_url(href)
    if url != "" && title != "" {
      append_result(sb, first, title, url, clean_text(snippet), "local")
      first = false
      count = count + 1
    }
    pos = close + 4
  }
  sb.write_string("]")
  sb.to_string()
}

///|
fn json_get_int(obj : String, key : String) -> Int32? {
  let pat = "\"" + key + "\""
  let len = obj.length()
  let mut pos = 0
  while pos < len {
    let idx = find_from(obj, pat, pos)
    if idx < 0 {
      return None
    }
    let mut i = idx + pat.length()
    while i < len && is_ws(obj.unsafe_char_at(i)) {
      i = i + 1
    }
    if i < len && obj.unsafe_char_at(i) == ':' {
      i = i + 1
      while i < len && is_ws(obj.unsafe_char_at(i)) {
        i = i + 1
      }
      let mut neg = false
      if i < len && obj.unsafe_char_at(i) == '-' {
        neg = true
        i = i + 1
      }
      let mut v : Int32 = 0
      let mut any = false
      while i < len {
        let c = obj.unsafe_char_at(i).to_int()
        if c >= 48 && c <= 57 {
          v = v * 10 + (c - 48)
          any = true
          i = i + 1
        } else {
          break
        }
      }
      if any {
        return Some(if neg {
          -v
        } else {
          v
        })
      }
      return None
    }
    pos = idx + 1
  }
  None
}

///|
// 当前工具调用状态（wasm 实例内，同一时刻只驱动一个工具调用）
let g_query : Array[String] = [""]
let g_count : Array[Int32] = [10]
let g_engine : Array[Int32] = [0]
let g_attempts : Array[String] = []
let g_active : Array[Bool] = [false]

///|
fn attempts_json() -> String {
  let sb = StringBuilder()
  sb.write_string("[")
  let mut first = true
  for a in g_attempts {
    if !first {
      sb.write_string(",")
    }
    first = false
    sb.write_string("\"" + json_escape(a) + "\"")
  }
  sb.write_string("]")
  sb.to_string()
}

///|
fn error_envelope(msg : String) -> String {
  "{\"type\":\"error\",\"message\":\"" + json_escape(msg) +
  "\",\"attempts\":" + attempts_json() + "}"
}

///|
fn next_request_envelope() -> String {
  let engine = g_engine[0]
  if engine >= ENGINE_COUNT {
    g_active[0] = false
    return error_envelope("所有搜索引擎均失败")
  }
  let name = engine_name(engine)
  let spec = build_request(engine, g_query[0], g_count[0])
  "{\"type\":\"http\",\"engine\":\"" + name + "\",\"request\":" + spec + "}"
}

///|
fn parse_engine_response(engine : Int32, s : String, n : Int32) -> String {
  if engine == 0 {
    parse_json_engine(s, "web", "description", "firecrawl", n)
  } else if engine == 1 {
    parse_json_engine(s, "results", "snippet", "keenable", n)
  } else if engine == 2 {
    parse_ddg_html(s, n)
  } else {
    "[]"
  }
}

#export_name("plugin_manifest")
pub fn plugin_manifest() -> Bytes {
  @utf8.encode("{\"id\":\"web-search\",\"name\":\"Web Search (MoonBit)\",\"description\":\"基于 MoonBit wasm 的联网搜索插件：Firecrawl → Keenable → DuckDuckGo HTML 自动故障转移；网络由独立 JS 代理执行。\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"web_search\",\"description\":\"联网搜索网页内容，返回结构化结果（标题、URL、摘要）。自动在 Firecrawl、Keenable、DuckDuckGo HTML 之间故障转移。\",\"parameters\":{\"type\":\"object\",\"properties\":{\"query\":{\"type\":\"string\",\"description\":\"搜索查询词\"},\"count\":{\"type\":\"number\",\"description\":\"返回结果数量，默认 10，最大 20\"}},\"required\":[\"query\"]}}}]}")
}

#export_name("plugin_call_begin")
pub fn plugin_call_begin(tool_name : Bytes, args_json : Bytes) -> Bytes {
  let name = @utf8.decode_lossy(tool_name).trim_space().to_string()
  g_attempts.clear()
  g_active[0] = false
  if name != "web_search" {
    return @utf8.encode("{\"type\":\"error\",\"message\":\"未知工具：" + json_escape(name) + "\"}")
  }
  let args = @utf8.decode_lossy(args_json)
  let query = get_or_empty(json_get_string(args, "query")).trim_space().to_string()
  if query == "" {
    return @utf8.encode("{\"type\":\"error\",\"message\":\"搜索词不能为空\"}")
  }
  let mut count : Int32 = 10
  match json_get_int(args, "count") {
    Some(c) => {
      count = if c < 1 {
        1
      } else if c > 20 {
        20
      } else {
        c
      }
    }
    None => ()
  }
  g_query[0] = query
  g_count[0] = count
  g_engine[0] = 0
  g_active[0] = true
  @utf8.encode(next_request_envelope())
}

#export_name("plugin_call_feed")
pub fn plugin_call_feed(status : Int32, body : Bytes) -> Bytes {
  if !g_active[0] {
    return @utf8.encode(error_envelope("当前没有进行中的搜索"))
  }
  let engine = g_engine[0]
  let name = engine_name(engine)
  let n = g_count[0]
  if status >= 200 && status < 300 {
    let s = @utf8.decode_lossy(body)
    let results = parse_engine_response(engine, s, n)
    if results != "[]" {
      g_active[0] = false
      return @utf8.encode("{\"type\":\"result\",\"engine\":\"" + name +
        "\",\"results\":" + results + ",\"attempts\":" + attempts_json() + "}")
    }
    g_attempts.push(name + ":empty")
  } else {
    g_attempts.push(name + ":HTTP " + status.to_string())
  }
  g_engine[0] = engine + 1
  @utf8.encode(next_request_envelope())
}
