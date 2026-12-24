///|
/// 十六进制工具（测试与调试用；wasm 侧 SSH 协议基本不需要，保留给宿主联调）
///
/// 注意：本工具链 Bytes 不可变，字节数组一律 FixedArray[Byte]。

///|
fn hex_digit(v : Int) -> Char {
  if v > 9 { (97 + v - 10).unsafe_to_char() } else { (48 + v).unsafe_to_char() }
}

///|
/// FixedArray[Byte] 前 len 字节 → 小写十六进制字符串
pub fn hex_of_fa(b : FixedArray[Byte], len : Int) -> String {
  let buf = @buffer.new()
  for i = 0; i < len; i = i + 1 {
    let v = b[i].to_int()
    buf.write_char_utf8(hex_digit(v >> 4))
    buf.write_char_utf8(hex_digit(v & 15))
  }
  @utf8.decode_lossy(buf.to_bytes()[:])
}

///|
/// Bytes → 小写十六进制字符串
pub fn hex_of(b : Bytes) -> String {
  let buf = @buffer.new()
  for i = 0; i < b.length(); i = i + 1 {
    let v = b[i].to_int()
    buf.write_char_utf8(hex_digit(v >> 4))
    buf.write_char_utf8(hex_digit(v & 15))
  }
  @utf8.decode_lossy(buf.to_bytes()[:])
}

///|
/// 十六进制字符串 → FixedArray[Byte]
pub fn from_hex(s : String) -> FixedArray[Byte] {
  let n = s.length() / 2
  let out : FixedArray[Byte] = FixedArray::make(n, b'\x00')
  let bytes = @utf8.encode(s)
  let mut v = 0
  let mut idx = 0
  for i = 0; i < n * 2; i = i + 1 {
    let c = bytes[i].to_int()
    let d = if c >= 48 && c <= 57 {
      c - 48
    } else if c >= 97 && c <= 102 {
      c - 87
    } else {
      c - 55
    }
    if i % 2 == 0 {
      v = d * 16
    } else {
      out[idx] = (v + d).to_byte()
      idx += 1
    }
  }
  out
}
