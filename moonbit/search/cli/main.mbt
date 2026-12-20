///|
/// 搜索命令行工具入口
/// 用法:
///   search <engine 0|1|2> <query> [count]            生成请求描述 JSON
///   search parse <engine 0|1|2> [count] <response>  解析响应，输出 JSON 结果数组

fn usage() -> Unit {
  println("usage: search <engine 0|1|2> <query> [count]")
  println("       search parse <engine 0|1|2> [count] <response-text>")
}

fn default_count() -> Int32 { 10 }

fn parse_count(s : String) -> Int32? {
  let mut v : Int32 = 0
  let mut any = false
  for ch in s {
    let c = ch.to_int()
    if c >= 48 && c <= 57 {
      v = v * 10 + (c - 48)
      any = true
    } else {
      return None
    }
  }
  if any { Some(v) } else { None }
}

fn main {
  let rawArgs = @env.args()
  let args = if rawArgs.length() > 0 && (rawArgs[0].contains("/") || rawArgs[0].ends_with(".exe")) {
    rawArgs[1:].to_array()
  } else {
    rawArgs
  }
  if args.length() == 0 {
    usage()
    @env.exit(0)
  }
  if args[0] == "parse" {
    if args.length() < 3 {
      usage()
      @env.exit(1)
    }
    let engine : Int32 = match parse_count(args[1]) {
      Some(v) => v
      None => {
        usage()
        @env.exit(1)
      }
    }
    let (count, body) = if args.length() >= 4 {
      match parse_count(args[2]) {
        Some(c) => (c, args[3])
        None => (default_count(), args[2])
      }
    } else {
      (default_count(), args[2])
    }
    let n = if count < 1 { 1 } else if count > 20 { 20 } else { count }
    let out = if engine == 0 {
      @lib.parse_json_engine(body, "web", "description", "firecrawl", n)
    } else if engine == 1 {
      @lib.parse_json_engine(body, "results", "snippet", "keenable", n)
    } else if engine == 2 {
      @lib.parse_ddg_html(body, n)
    } else {
      "[]"
    }
    println(out)
    @env.exit(0)
  }
  if args.length() < 2 {
    usage()
    @env.exit(1)
  }
  let engine : Int32 = match parse_count(args[0]) {
    Some(v) => v
    None => {
      usage()
      @env.exit(1)
    }
  }
  let count = if args.length() >= 3 {
    match parse_count(args[2]) {
      Some(c) => c
      None => default_count()
    }
  } else {
    default_count()
  }
  let n = if count < 1 { 1 } else if count > 20 { 20 } else { count }
  if engine < 0 || engine >= @lib.ENGINE_COUNT {
    usage()
    @env.exit(1)
  }
  println(@lib.build_request(engine, args[1], n))
}
