///|
/// SHA-256 / HMAC-SHA256（SSH 传输层 KDF 与交换哈希）
///
/// 算法实现参考 FIPS 180-4。注意：本工具链的 Bytes 不可变，内部缓冲区一律用
/// FixedArray[Byte]；对外仍然返回 Bytes（FixedArray↔Bytes 布局兼容）。

///|
let sha256_k : FixedArray[UInt32] = [
  0x428a2f98U, 0x71374491U, 0xb5c0fbcfU, 0xe9b5dba5U, 0x3956c25bU, 0x59f111f1U,
  0x923f82a4U, 0xab1c5ed5U, 0xd807aa98U, 0x12835b01U, 0x243185beU, 0x550c7dc3U,
  0x72be5d74U, 0x80deb1feU, 0x9bdc06a7U, 0xc19bf174U, 0xe49b69c1U, 0xefbe4786U,
  0x0fc19dc6U, 0x240ca1ccU, 0x2de92c6fU, 0x4a7484aaU, 0x5cb0a9dcU, 0x76f988daU,
  0x983e5152U, 0xa831c66dU, 0xb00327c8U, 0xbf597fc7U, 0xc6e00bf3U, 0xd5a79147U,
  0x06ca6351U, 0x14292967U, 0x27b70a85U, 0x2e1b2138U, 0x4d2c6dfcU, 0x53380d13U,
  0x650a7354U, 0x766a0abbU, 0x81c2c92eU, 0x92722c85U, 0xa2bfe8a1U, 0xa81a664bU,
  0xc24b8b70U, 0xc76c51a3U, 0xd192e819U, 0xd6990624U, 0xf40e3585U, 0x106aa070U,
  0x19a4c116U, 0x1e376c08U, 0x2748774cU, 0x34b0bcb5U, 0x391c0cb3U, 0x4ed8aa4aU,
  0x5b9cca4fU, 0x682e6ff3U, 0x748f82eeU, 0x78a5636fU, 0x84c87814U, 0x8cc70208U,
  0x90befffaU, 0xa4506cebU, 0xbef9a3f7U, 0xc67178f2U,
]

///|
let sha256_init : FixedArray[UInt32] = [
  0x6a09e667U, 0xbb67ae85U, 0x3c6ef372U, 0xa54ff53aU, 0x510e527fU, 0x9b05688cU,
  0x1f83d9abU, 0x5be0cd19U,
]

///|
fn rotr32(x : UInt32, n : Int) -> UInt32 {
  (x >> n) | (x << (32 - n))
}

///|
fn u32_be_b(bytes : Bytes, offset : Int) -> UInt32 {
  (bytes[offset].to_int().reinterpret_as_uint() << 24) |
  (bytes[offset + 1].to_int().reinterpret_as_uint() << 16) |
  (bytes[offset + 2].to_int().reinterpret_as_uint() << 8) |
  bytes[offset + 3].to_int().reinterpret_as_uint()
}

///|
fn u32_be_f(bytes : FixedArray[Byte], offset : Int) -> UInt32 {
  (bytes[offset].to_int().reinterpret_as_uint() << 24) |
  (bytes[offset + 1].to_int().reinterpret_as_uint() << 16) |
  (bytes[offset + 2].to_int().reinterpret_as_uint() << 8) |
  bytes[offset + 3].to_int().reinterpret_as_uint()
}

///|
fn put_u32_be_f(bytes : FixedArray[Byte], offset : Int, value : UInt32) -> Unit {
  bytes[offset] = (value >> 24).to_byte()
  bytes[offset + 1] = (value >> 16).to_byte()
  bytes[offset + 2] = (value >> 8).to_byte()
  bytes[offset + 3] = value.to_byte()
}

///|
fn sha256_compress(state : FixedArray[UInt32], block : FixedArray[Byte], offset : Int) -> Unit {
  let w : FixedArray[UInt32] = FixedArray::make(64, 0U)
  for i = 0; i < 16; i = i + 1 {
    w[i] = u32_be_f(block, offset + i * 4)
  }
  for i = 16; i < 64; i = i + 1 {
    let s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3)
    let s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10)
    w[i] = w[i - 16] + s0 + w[i - 7] + s1
  }
  let mut a = state[0]
  let mut b = state[1]
  let mut c = state[2]
  let mut d = state[3]
  let mut e = state[4]
  let mut f = state[5]
  let mut g = state[6]
  let mut h = state[7]
  for i = 0; i < 64; i = i + 1 {
    let s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)
    let ch = (e & f) ^ (e.lnot() & g)
    let temp1 = h + s1 + ch + sha256_k[i] + w[i]
    let s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)
    let maj = (a & b) ^ (a & c) ^ (b & c)
    let temp2 = s0 + maj
    h = g
    g = f
    f = e
    e = d + temp1
    d = c
    c = b
    b = a
    a = temp1 + temp2
  }
  state[0] = state[0] + a
  state[1] = state[1] + b
  state[2] = state[2] + c
  state[3] = state[3] + d
  state[4] = state[4] + e
  state[5] = state[5] + f
  state[6] = state[6] + g
  state[7] = state[7] + h
}

///|
/// 对 data[offset, offset+len) 计算 SHA-256，返回 32 字节摘要
pub fn sha256(data : Bytes, offset : Int, len : Int) -> Bytes {
  let len2 = if len < 0 { 0 } else { len }
  let buf : FixedArray[Byte] = FixedArray::make(len2 + 136, b'\x00')
  for i = 0; i < len2; i = i + 1 {
    buf[i] = data[offset + i]
  }
  sha256_impl(buf, 0, len2)
}

///|
/// 对 FixedArray 数据计算（内部用，调用方须保证缓冲尾有 136 字节余量）
pub fn sha256_fa(data : FixedArray[Byte], offset : Int, len : Int) -> Bytes {
  let len2 = if len < 0 { 0 } else { len }
  let buf : FixedArray[Byte] = FixedArray::make(len2 + 136, b'\x00')
  for i = 0; i < len2; i = i + 1 {
    buf[i] = data[offset + i]
  }
  sha256_impl(buf, 0, len2)
}

///|
fn sha256_impl(buf : FixedArray[Byte], offset : Int, len : Int) -> Bytes {
  let state : FixedArray[UInt32] = FixedArray::make(8, 0U)
  for i = 0; i < 8; i = i + 1 {
    state[i] = sha256_init[i]
  }
  let mut p = offset
  while p + 64 <= len {
    sha256_compress(state, buf, p)
    p += 64
  }
  let remain = len - p
  buf[p + remain] = b'\x80'
  // 位长（128 位大端中取高/低 32 位）：len < 2^29 时高位恒为 0
  let bit_hi = (len >> 29).reinterpret_as_uint()
  let bit_lo = (len * 8).reinterpret_as_uint()
  if remain < 56 {
    put_u32_be_f(buf, p + 56, bit_hi)
    put_u32_be_f(buf, p + 60, bit_lo)
    sha256_compress(state, buf, p)
  } else {
    put_u32_be_f(buf, p + 120, bit_hi)
    put_u32_be_f(buf, p + 124, bit_lo)
    sha256_compress(state, buf, p)
    sha256_compress(state, buf, p + 64)
  }
  let out : FixedArray[Byte] = FixedArray::make(32, b'\x00')
  for i = 0; i < 8; i = i + 1 {
    put_u32_be_f(out, i * 4, state[i])
  }
  Bytes::from_array(out)
}

///|
/// HMAC-SHA256(key 前 key_len 字节, data 前 data_len 字节)
pub fn hmac_sha256(key : Bytes, key_len : Int, data : Bytes, data_len : Int) -> Bytes {
  let block_size = 64
  let k : FixedArray[Byte] = FixedArray::make(64, b'\x00')
  let mut k_len = key_len
  if key_len > block_size {
    let h = sha256(key, 0, key_len)
    for i = 0; i < 32; i = i + 1 {
      k[i] = h[i]
    }
    k_len = 32
  } else {
    for i = 0; i < key_len; i = i + 1 {
      k[i] = key[i]
    }
  }
  let ipad : FixedArray[Byte] = FixedArray::make(block_size, (0x36).to_byte())
  let opad : FixedArray[Byte] = FixedArray::make(block_size, (0x5c).to_byte())
  for i = 0; i < k_len; i = i + 1 {
    ipad[i] = k[i] ^ (0x36).to_byte()
    opad[i] = k[i] ^ (0x5c).to_byte()
  }
  let inner : FixedArray[Byte] = FixedArray::make(block_size + data_len, b'\x00')
  for i = 0; i < block_size; i = i + 1 {
    inner[i] = ipad[i]
  }
  for i = 0; i < data_len; i = i + 1 {
    inner[block_size + i] = data[i]
  }
  let inner_hash = sha256_fa(inner, 0, block_size + data_len)
  let outer : FixedArray[Byte] = FixedArray::make(block_size + 32, b'\x00')
  for i = 0; i < block_size; i = i + 1 {
    outer[i] = opad[i]
  }
  for i = 0; i < 32; i = i + 1 {
    outer[block_size + i] = inner_hash[i]
  }
  sha256_fa(outer, 0, block_size + 32)
}

///|
/// FixedArray[Byte] → Bytes（拷贝）
pub fn bytes_of_fa(arr : FixedArray[Byte]) -> Bytes {
  Bytes::from_array(arr)
}
