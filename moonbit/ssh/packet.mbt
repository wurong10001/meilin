///|
/// SSH 传输层包格式与消息编解码（RFC 4253）
///
/// 约定：字节缓冲一律 FixedArray[Byte]（本工具链 Bytes 不可变）；
/// 发送侧用 @buffer.Buffer 累积，再拷贝进 FixedArray。
/// 大端整数；string = u32 长度 + 原始字节；mpint = 去前导零、最高位置 1 时补 0x00。

///|
/// 大端 u32 写入 Buffer
fn buf_u32(buf : Buffer, value : Int) -> Unit {
  buf.write_byte((value >> 24).to_byte())
  buf.write_byte((value >> 16).to_byte())
  buf.write_byte((value >> 8).to_byte())
  buf.write_byte(value.to_byte())
}

///|
fn buf_byte(buf : Buffer, value : Int) -> Unit {
  buf.write_byte(value.to_byte())
}

///|
fn buf_bytes(buf : Buffer, data : FixedArray[Byte], off : Int, len : Int) -> Unit {
  for i = 0; i < len; i = i + 1 {
    buf.write_byte(data[off + i])
  }
}

///|
/// 字符串（u32 长度 + UTF-8）
fn buf_string(buf : Buffer, s : String) -> Unit {
  let bytes = @utf8.encode(s)
  buf_u32(buf, bytes.length())
  for i = 0; i < bytes.length(); i = i + 1 {
    buf.write_byte(bytes[i])
  }
}

///|
fn buf_string_raw(buf : Buffer, data : FixedArray[Byte], off : Int, len : Int) -> Unit {
  buf_u32(buf, len)
  buf_bytes(buf, data, off, len)
}

///|
/// mpint：大端、正数（0x00 前缀当最高位为 1）
fn buf_mpint(buf : Buffer, data : FixedArray[Byte], off : Int, len : Int) -> Unit {
  var start = off
  var n = len
  // 去前导零
  while n > 0 && data[start] == 0 {
    start += 1
    n -= 1
  }
  var pad = 0
  if n > 0 && (data[start].to_int() & 0x80) != 0 {
    pad = 1
  }
  buf_u32(buf, n + pad)
  if pad == 1 {
    buf.write_byte(b'\x00')
  }
  buf_bytes(buf, data, start, n)
}

///|
/// 读取游标
struct SshIn {
  buf : FixedArray[Byte]
  mut pos : Int
  len : Int
}

///|
fn SshIn::new(buf : FixedArray[Byte], len : Int) -> SshIn {
  { buf: buf, pos: 0, len: len }
}

///|
fn SshIn::in_byte(self : SshIn) -> Int {
  if self.pos >= self.len {
    return -1
  }
  let v = self.buf[self.pos].to_int()
  self.pos += 1
  v
}

///|
fn SshIn::in_u32(self : SshIn) -> Int {
  let b0 = self.in_byte()
  let b1 = self.in_byte()
  let b2 = self.in_byte()
  let b3 = self.in_byte()
  if b0 < 0 || b1 < 0 || b2 < 0 || b3 < 0 {
    return -1
  }
  (b0 << 24) | (b1 << 16) | (b2 << 8) | b3
}

///|
/// 读出一段原始字节（拷贝），失败返回 None
fn SshIn::in_take(self : SshIn, n : Int) -> FixedArray[Byte]? {
  if n < 0 || self.pos + n > self.len {
    return None
  }
  let out : FixedArray[Byte] = FixedArray::make(n, b'\x00')
  for i = 0; i < n; i = i + 1 {
    out[i] = self.buf[self.pos + i]
  }
  self.pos += n
  Some(out)
}

///|
/// string → 原始字节
fn SshIn::in_string(self : SshIn) -> FixedArray[Byte]? {
  let n = self.in_u32()
  if n < 0 {
    return None
  }
  self.in_take(n)
}

///|
fn SshIn::in_skip(self : SshIn, n : Int) -> Unit {
  self.pos += n
}

///|
/// 名单类字符串里找第一个 client 支持的算法
fn name_list_pick(list : String, wanted : Array[String]) -> String {
  for j = 0; j < wanted.length(); j = j + 1 {
    if list.contains(wanted[j]) {
      return wanted[j]
    }
  }
  ""
}
