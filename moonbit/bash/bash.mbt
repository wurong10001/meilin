///|
/// bash —— POSIX 子集 shell 解析器（wasm32 模块）
///
/// wasm 侧只做语法解析与编排计划，真正的文件/命令执行在 JS 宿主。
/// 与 sha1 / netcurl 同一套 ABI（Bytes 指针 + 长度在 ptr-4）：
///   alloc(n) -> Bytes 指针
///   bash_version() -> Int           解析器版本号
///   bash_parse(src, src_len, env, env_len, out, out_cap) -> Int
///     src：命令行 UTF-8 字节；env：形如 "HOME=/x\0PWD=/x/y\0" 的环境串
///     out：写回 JSON 计划；返回写入字节数，-1 表示 out_cap 太小
///
/// 支持的语法子集：
///   单引号（字面）/双引号（允许 $ 与 \" \\ \$ 转义）、反斜杠转义、行尾续行
///   $VAR / ${VAR} 展开（未定义为空串）、行首 ~ 展开为 $HOME
///   管道 |、重定向 < > >> 2>、命令分隔 ; && || & 与换行、# 注释
///
/// 输出 JSON：
///   {"ok":true,"jobs":[{"op":";","cmds":[
///      {"argv":["ls","-l"],"in":"f","out":"o","append":false,"err":"e"}]}]}
///   {"ok":false,"error":"语法错误：…","jobs":[]}

///|
pub const BASH_VERSION : Int = 1

///|
struct Cmd {
  argv : Array[String]
  mut r_in : String
  mut r_out : String
  mut r_append : Bool
  mut r_err : String
}

///|
fn Cmd::new() -> Cmd {
  { argv: [], r_in: "", r_out: "", r_append: false, r_err: "" }
}

///|
fn Cmd::has_redirect(self : Cmd) -> Bool {
  self.r_in != "" || self.r_out != "" || self.r_err != ""
}

///|
struct Job {
  cmds : Array[Cmd]
  op : String // 该 pipeline 与下一个 job 的衔接方式：";" "&&" "||" "&" ""（末尾）
}

///|
struct Parser {
  src : Bytes
  len : Int
  env : Bytes
  env_len : Int
  mut pos : Int
  word : Buffer
  mut has_word : Bool // 引号产生的空单词也算 argv 一项
  jobs : Array[Job]
  mut cmds : Array[Cmd]
  mut cur : Cmd
  mut error : String
  mut pipe_pending : Bool // | 之后还没有出现命令
}

///|
fn Parser::new(src : Bytes, src_len : Int, env : Bytes, env_len : Int) -> Parser {
  {
    src: src,
    len: src_len,
    env: env,
    env_len: env_len,
    pos: 0,
    word: @buffer.new(),
    has_word: false,
    jobs: [],
    cmds: [],
    cur: Cmd::new(),
    error: "",
    pipe_pending: false
  }
}

///|
fn Parser::is_word_pending(self : Parser) -> Bool {
  self.has_word || self.word.length() > 0
}

///|
fn Parser::flush_word(self : Parser) -> Unit {
  if self.is_word_pending() {
    let bytes = self.word.to_bytes()
    self.cur.argv.push(@utf8.decode_lossy(bytes[:]))
    self.word.reset()
    self.has_word = false
    self.pipe_pending = false
  }
}

///|
fn Parser::flush_cmd(self : Parser) -> Unit {
  self.flush_word()
  if self.cur.argv.length() > 0 || self.cur.has_redirect() {
    self.cmds.push(self.cur)
    self.cur = Cmd::new()
  }
}

///|
fn Parser::finish_pipeline(self : Parser, op : String) -> Unit {
  self.flush_cmd()
  if self.pipe_pending && self.error == "" {
    self.error = "语法错误：| 后面缺少命令"
    return
  }
  if self.cmds.length() > 0 {
    self.jobs.push({ cmds: self.cmds, op: op })
    self.cmds = []
  }
}

///|
fn Parser::peek0(self : Parser) -> Int {
  if self.pos < self.len { self.src[self.pos].to_int() } else { -1 }
}

///|
fn Parser::peek1(self : Parser) -> Int {
  let p = self.pos + 1
  if p < self.len { self.src[p].to_int() } else { -1 }
}

///|
fn Parser::is_separator(self : Parser, c : Int) -> Bool {
  c == ' '.to_int() ||
  c == '\t'.to_int() ||
  c == '\n'.to_int() ||
  c == '\r'.to_int() ||
  c == ';'.to_int() ||
  c == '|'.to_int() ||
  c == '&'.to_int() ||
  c == '<'.to_int() ||
  c == '>'.to_int()
}

///|
fn Parser::bytes_to_string(self : Parser, from : Int, to : Int) -> String {
  if to <= from {
    ""
  } else {
    @utf8.decode_lossy(self.src[from : to])
  }
}

///|
fn Parser::env_lookup(self : Parser, key : String) -> String {
  let n = self.env_len
  let kb = @utf8.encode(key)
  let klen = kb.length()
  let mut i = 0
  while i < n {
    let mut j = i
    while j < n && self.env[j] != b'\x00' {
      j += 1
    }
    let mut k = i
    while k < j && self.env[k] != b'=' {
      k += 1
    }
    if k < j && k - i == klen {
      let mut matched = true
      let mut t = 0
      while matched && t < klen {
        if kb[t] != self.env[i + t] {
          matched = false
        }
        t += 1
      }
      if matched {
        return self.env_bytes_to_string(k + 1, j)
      }
    }
    i = j + 1
  }
  ""
}

///|
fn Parser::env_bytes_to_string(self : Parser, from : Int, to : Int) -> String {
  if to <= from {
    ""
  } else {
    @utf8.decode_lossy(self.env[from : to])
  }
}

///|
fn Parser::read_single_quoted(self : Parser) -> Unit {
  // pos 指向开始的 '；把字面内容压入 word，直到闭合 '
  self.pos += 1
  self.has_word = true
  while self.pos < self.len {
    let b = self.src[self.pos]
    if b == b'\'' {
      self.pos += 1
      return
    }
    self.word.write_byte(b)
    self.pos += 1
  }
  self.error = "语法错误：单引号未闭合"
}

///|
fn Parser::read_double_quoted(self : Parser) -> Unit {
  // pos 指向开始的 "；支持 $ 展开与 \" \\ \$ \` 转义
  self.pos += 1
  self.has_word = true
  while self.pos < self.len {
    let b = self.src[self.pos]
    if b == b'"' {
      self.pos += 1
      return
    }
    if b == b'\\' {
      let nx = self.peek1()
      if nx == '"'.to_int() || nx == '\\'.to_int() || nx == '$'.to_int() || nx == '`'.to_int() {
        self.word.write_byte(self.src[self.pos + 1])
        self.pos += 2
      } else if self.pos + 1 < self.len {
        self.word.write_byte(b'\\')
        self.pos += 1
      } else {
        self.pos += 1
      }
    } else if b == b'$' {
      self.read_expansion()
    } else {
      self.word.write_byte(b)
      self.pos += 1
    }
  }
  self.error = "语法错误：双引号未闭合"
}

///|
fn Parser::read_expansion(self : Parser) -> Unit {
  // pos 指向 $；读出变量名并展开为 env 值（未定义为空串）
  self.pos += 1
  let braced = self.pos < self.len && self.src[self.pos] == b'{'
  if braced {
    self.pos += 1
  }
  let start = self.pos
  while self.pos < self.len {
    let b = self.src[self.pos]
    let v = b.to_int()
    if (v >= 'a'.to_int() && v <= 'z'.to_int()) ||
      (v >= 'A'.to_int() && v <= 'Z'.to_int()) ||
      (v >= '0'.to_int() && v <= '9'.to_int()) ||
      b == b'_' {
      self.pos += 1
    } else {
      break
    }
  }
  let name = self.bytes_to_string(start, self.pos)
  if braced {
    if self.pos < self.len && self.src[self.pos] == b'}' {
      self.pos += 1
    } else {
      self.error = "语法错误：${ 缺少 }"
      return
    }
  }
  if name == "" {
    // 单独的 $ 原样保留
    self.word.write_byte(b'$')
    return
  }
  self.word.write_string_utf8(self.env_lookup(name))
}

///|
fn Parser::try_tilde(self : Parser) -> Unit {
  // 行首位置的 ~：后接 / 或分隔符时展开为 $HOME
  let nx = self.peek1()
  if self.pos == 0 || self.is_separator(self.src[self.pos - 1].to_int()) {
    if nx == -1 || nx == '/'.to_int() || self.is_separator(nx) || nx == ':'.to_int() {
      self.word.write_string_utf8(self.env_lookup("HOME"))
      self.pos += 1
      return
    }
  }
  self.word.write_byte(b'~')
  self.pos += 1
}

///|
fn Parser::redirect_target(self : Parser) -> String {
  // 读重定向目标文件名：跳过前置空白，读一个单词（支持引号/转义/展开）
  while self.pos < self.len {
    let v = self.peek0()
    if v == ' '.to_int() || v == '\t'.to_int() {
      self.pos += 1
    } else {
      break
    }
  }
  while self.pos < self.len && self.error == "" {
    let v = self.peek0()
    if v == -1 || self.is_separator(v) {
      break
    }
    match v {
      c if c == '\''.to_int() => self.read_single_quoted()
      c if c == '"'.to_int() => self.read_double_quoted()
      c if c == '\\'.to_int() => {
        if self.pos + 1 < self.len {
          self.word.write_byte(self.src[self.pos + 1])
          self.pos += 2
        } else {
          self.pos += 1
        }
      }
      c if c == '$'.to_int() => self.read_expansion()
      _ => {
        self.word.write_byte(self.src[self.pos])
        self.pos += 1
      }
    }
  }
  let nbytes = self.word.length()
  let out = if nbytes > 0 {
    let bytes = self.word.to_bytes()
    @utf8.decode_lossy(bytes[:])
  } else {
    ""
  }
  self.word.reset()
  self.has_word = false
  out
}

///|
fn Parser::parse_redirect_out(self : Parser) -> Unit {
  self.flush_word()
  self.pos += 1 // 跳过 >
  let append = if self.peek0() == '>'.to_int() {
    self.pos += 1
    true
  } else {
    false
  }
  let target = self.redirect_target()
  if target == "" {
    self.error = "语法错误：重定向缺少文件名"
  } else {
    self.cur.r_out = target
    self.cur.r_append = append
    self.pipe_pending = false
  }
}

///|
fn Parser::parse_redirect_in(self : Parser) -> Unit {
  self.flush_word()
  self.pos += 1 // 跳过 <
  let target = self.redirect_target()
  if target == "" {
    self.error = "语法错误：重定向缺少文件名"
  } else {
    self.cur.r_in = target
    self.pipe_pending = false
  }
}

///|
fn Parser::parse_redirect_err(self : Parser) -> Unit {
  // pos 已跨过 "2>"
  let target = self.redirect_target()
  if target == "" {
    self.error = "语法错误：重定向缺少文件名"
  } else {
    self.cur.r_err = target
    self.pipe_pending = false
  }
}

///|
fn Parser::run(self : Parser) -> Unit {
  while self.pos < self.len && self.error == "" {
    let v = self.peek0()
    match v {
      c if c == ' '.to_int() || c == '\t'.to_int() || c == '\r'.to_int() => {
        self.flush_word()
        self.pos += 1
      }
      c if c == '\n'.to_int() => {
        self.finish_pipeline(";")
        self.pos += 1
      }
      c if c == '#'.to_int() => {
        if self.is_word_pending() {
          self.word.write_byte(b'#')
          self.pos += 1
        } else {
          while self.pos < self.len && self.src[self.pos] != b'\n' {
            self.pos += 1
          }
        }
      }
      c if c == ';'.to_int() => {
        self.finish_pipeline(";")
        self.pos += 1
      }
      c if c == '&'.to_int() => {
        if self.peek1() == '&'.to_int() {
          self.finish_pipeline("&&")
          self.pos += 2
        } else {
          self.finish_pipeline("&")
          self.pos += 1
        }
      }
      c if c == '|'.to_int() => {
        if self.peek1() == '|'.to_int() {
          self.finish_pipeline("||")
          self.pos += 2
        } else {
          self.flush_word()
          if self.cur.argv.length() == 0 && !self.cur.has_redirect() {
            self.error = "语法错误：| 前面缺少命令"
          } else {
            self.cmds.push(self.cur)
            self.cur = Cmd::new()
            self.pipe_pending = true
            self.pos += 1
          }
        }
      }
      c if c == '<'.to_int() => self.parse_redirect_in()
      c if c == '>'.to_int() => self.parse_redirect_out()
      c if c == '2'.to_int() => {
        if !self.is_word_pending() && self.peek1() == '>'.to_int() {
          self.pos += 2
          self.parse_redirect_err()
        } else {
          self.word.write_byte(b'2')
          self.pos += 1
        }
      }
      c if c == '\\'.to_int() => {
        if self.peek1() == '\n'.to_int() {
          self.pos += 2 // 行尾续行
        } else if self.pos + 1 < self.len {
          self.word.write_byte(self.src[self.pos + 1])
          self.pos += 2
        } else {
          self.error = "语法错误：行尾反斜杠"
        }
      }
      c if c == '\''.to_int() => self.read_single_quoted()
      c if c == '"'.to_int() => self.read_double_quoted()
      c if c == '$'.to_int() => self.read_expansion()
      c if c == '~'.to_int() => self.try_tilde()
      _ => {
        self.word.write_byte(self.src[self.pos])
        self.pos += 1
      }
    }
  }
  if self.error == "" {
    self.finish_pipeline("")
  }
}

///|
fn json_escape(buf : Buffer, s : String) -> Unit {
  buf.write_byte(b'"')
  for c in s {
    match c {
      '"' => buf.write_string_utf8("\\\"")
      '\\' => buf.write_string_utf8("\\\\")
      '\n' => buf.write_string_utf8("\\n")
      '\r' => buf.write_string_utf8("\\r")
      '\t' => buf.write_string_utf8("\\t")
      _ => {
        let v = c.to_int()
        if v < 0x20 {
          // 控制字符：\u00XX
          let hex = "0123456789abcdef"
          buf.write_string_utf8("\\u00")
          buf.write_byte(hex[v / 16].to_int().to_byte())
          buf.write_byte(hex[v % 16].to_int().to_byte())
        } else {
          buf.write_char_utf8(c)
        }
      }
    }
  }
  buf.write_byte(b'"')
}

///|
fn build_plan(jobs : Array[Job]) -> Buffer {
  let buf = @buffer.new()
  buf.write_string_utf8("{\"ok\":true,\"jobs\":[")
  let njobs = jobs.length()
  for i = 0; i < njobs; i = i + 1 {
    if i > 0 {
      buf.write_byte(b',')
    }
    let job = jobs[i]
    buf.write_string_utf8("{\"op\":")
    json_escape(buf, job.op)
    buf.write_string_utf8(",\"cmds\":[")
    let ncmds = job.cmds.length()
    for j = 0; j < ncmds; j = j + 1 {
      if j > 0 {
        buf.write_byte(b',')
      }
      let cmd = job.cmds[j]
      buf.write_string_utf8("{\"argv\":[")
      let nargs = cmd.argv.length()
      for k = 0; k < nargs; k = k + 1 {
        if k > 0 {
          buf.write_byte(b',')
        }
        json_escape(buf, cmd.argv[k])
      }
      buf.write_string_utf8("],\"in\":")
      json_escape(buf, cmd.r_in)
      buf.write_string_utf8(",\"out\":")
      json_escape(buf, cmd.r_out)
      buf.write_string_utf8(",\"append\":")
      buf.write_string_utf8(if cmd.r_append { "true" } else { "false" })
      buf.write_string_utf8(",\"err\":")
      json_escape(buf, cmd.r_err)
      buf.write_byte(b'}')
    }
    buf.write_byte(b']')
    buf.write_byte(b'}')
  }
  buf.write_string_utf8("]}")
  buf
}

///|
fn build_error(msg : String) -> Buffer {
  let buf = @buffer.new()
  buf.write_string_utf8("{\"ok\":false,\"error\":")
  json_escape(buf, msg)
  buf.write_string_utf8(",\"jobs\":[]}")
  buf
}

///|
#export_name("alloc")
pub fn alloc(n : Int) -> Bytes {
  Bytes::make(n, b'\x00')
}

///|
#export_name("bash_version")
pub fn bash_version() -> Int {
  BASH_VERSION
}

///|
#export_name("bash_parse")
pub fn bash_parse(
  src : Bytes,
  src_len : Int,
  env : Bytes,
  env_len : Int,
  out : FixedArray[Byte],
  out_cap : Int) -> Int {
  let parser = Parser::new(src, src_len, env, env_len)
  parser.run()
  let buf = if parser.error != "" {
    build_error(parser.error)
  } else {
    build_plan(parser.jobs)
  }
  let n = buf.length()
  if n > out_cap {
    return -1
  }
  let bytes = buf.to_bytes()
  for i = 0; i < n; i = i + 1 {
    out[i] = bytes[i]
  }
  n
}
