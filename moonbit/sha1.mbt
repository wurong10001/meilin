///|
/// MoonBit SHA-1（wasm32 热点加速模块）
///
/// 对 JS 暴露的 ABI：
///   alloc(n)       → 返回一块 n 字节的 MoonBit Bytes 指针（i32），JS 写内存后传入 sha1
///   sha1(ptr, len) → 返回 20 字节 digest 的 Bytes 指针，JS 从线性内存读 20 字节
/// 内存线性布局与 MoonBit wasm1 ABI 一致：Bytes 指针指向数据区，长度存在 ptr-4。

///|
fn rotl(x : UInt32, n : Int) -> UInt32 {
  let s = n & 31
  if s == 0 {
    x
  } else {
    (x << s) | (x >> (32 - s))
  }
}

///|
fn sha1_block(h : FixedArray[UInt32], data : Bytes, off : Int) -> Unit {
  let w : FixedArray[UInt32] = FixedArray::make(80, 0U)
  for i = 0; i < 16; i = i + 1 {
    let j = off + i * 4
    w[i] = (data[j].to_uint() << 24) | (data[j + 1].to_uint() << 16) |
      (data[j + 2].to_uint() << 8) | data[j + 3].to_uint()
  }
  for i = 16; i < 80; i = i + 1 {
    w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1)
  }
  let mut a = h[0]
  let mut b = h[1]
  let mut c = h[2]
  let mut d = h[3]
  let mut e = h[4]
  for i = 0; i < 80; i = i + 1 {
    let f : UInt32 = if i < 20 {
      (b & c) | (b.lnot() & d)
    } else if i < 40 {
      b ^ c ^ d
    } else if i < 60 {
      (b & c) | (b & d) | (c & d)
    } else {
      b ^ c ^ d
    }
    let k : UInt32 = if i < 20 {
      0x5A827999U
    } else if i < 40 {
      0x6ED9EBA1U
    } else if i < 60 {
      0x8F1BBCDCU
    } else {
      0xCA62C1D6U
    }
    let temp = rotl(a, 5) + f + e + k + w[i]
    e = d
    d = c
    c = rotl(b, 30)
    b = a
    a = temp
  }
  h[0] = h[0] + a
  h[1] = h[1] + b
  h[2] = h[2] + c
  h[3] = h[3] + d
  h[4] = h[4] + e
}

///|
#export_name("alloc")
pub fn alloc(n : Int) -> Bytes {
  Bytes::make(n, b'\x00')
}

///|
#export_name("sha1")
pub fn sha1(data : Bytes, len : Int) -> Bytes {
  let h = FixedArray::make(5, 0U)
  h[0] = 0x67452301U
  h[1] = 0xEFCDAB89U
  h[2] = 0x98BADCFEU
  h[3] = 0x10325476U
  h[4] = 0xC3D2E1F0U

  let full = len / 64
  for i = 0; i < full; i = i + 1 {
    sha1_block(h, data, i * 64)
  }
  let rem = len - full * 64
  let pad_len = if rem < 56 { 1 } else { 2 }
  let pad : FixedArray[Byte] = FixedArray::make(pad_len * 64, b'\x00')
  for i = 0; i < rem; i = i + 1 {
    pad[i] = data[full * 64 + i]
  }
  pad[rem] = b'\x80'
  let bits = len.to_uint64() * 8UL
  let pos = pad_len * 64 - 8
  for i = 0; i < 8; i = i + 1 {
    pad[pos + i] = (bits >> (56 - i * 8)).to_byte()
  }
  let pad_b = Bytes::from_array(pad)
  for i = 0; i < pad_len; i = i + 1 {
    sha1_block(h, pad_b, i * 64)
  }

  let out : FixedArray[Byte] = FixedArray::make(20, b'\x00')
  for i = 0; i < 5; i = i + 1 {
    let v = h[i]
    out[i * 4] = (v >> 24).to_byte()
    out[i * 4 + 1] = (v >> 16).to_byte()
    out[i * 4 + 2] = (v >> 8).to_byte()
    out[i * 4 + 3] = v.to_byte()
  }
  Bytes::from_array(out)
}
