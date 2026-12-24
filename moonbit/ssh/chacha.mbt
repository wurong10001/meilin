///|
/// ChaCha20 / Poly1305 —— chacha20-poly1305@openssh.com 传输加密
///
/// 参照 RFC 8439。SSH 的 AEAD 构造（OpenSSH cipher-chachapoly.c）：
///   - 每方向 64 字节密钥：main = key[0:32]，header = key[32:64]
///   - nonce12 = 00 00 00 00 || seq(8 字节大端)
///   - poly 密钥 = chacha20(main, counter=0, nonce12) 的前 32 字节
///   - 4 字节长度字段用 header 以 counter=0 加密
///   - 负载（padding_len+payload+padding）用 main 以 counter=1 起加密
///   - poly1305 标签 = poly(poly_key, 加密后的长度 || 加密后的负载)

///|
let sigma : FixedArray[Byte] = [
  b'e', b'x', b'p', b'a', b'n', b'd', b' ', b'3', b'2', b'-', b'b', b'y', b't', b'e', b' ', b'k',
]

///|
fn rotl32(x : UInt32, n : Int) -> UInt32 {
  (x << n) | (x >> (32 - n))
}

///|
fn quarter_round(s : FixedArray[UInt32], a : Int, b : Int, c : Int, d : Int) -> Unit {
  s[a] = s[a] + s[b]
  s[d] = rotl32(s[d] ^ s[a], 16)
  s[c] = s[c] + s[d]
  s[b] = rotl32(s[b] ^ s[c], 12)
  s[a] = s[a] + s[b]
  s[d] = rotl32(s[d] ^ s[a], 8)
  s[c] = s[c] + s[d]
  s[b] = rotl32(s[b] ^ s[c], 7)
}

///|
fn load_u32_le(src : FixedArray[Byte], offset : Int) -> UInt32 {
  src[offset].to_int().reinterpret_as_uint() |
  (src[offset + 1].to_int().reinterpret_as_uint() << 8) |
  (src[offset + 2].to_int().reinterpret_as_uint() << 16) |
  (src[offset + 3].to_int().reinterpret_as_uint() << 24)
}

///|
fn put_u32_le_f(bytes : FixedArray[Byte], offset : Int, value : UInt32) -> Unit {
  bytes[offset] = value.to_byte()
  bytes[offset + 1] = (value >> 8).to_byte()
  bytes[offset + 2] = (value >> 16).to_byte()
  bytes[offset + 3] = (value >> 24).to_byte()
}

///|
/// 生成 64 字节密钥流：key 32 字节、counter、nonce 12 字节
pub fn chacha20_block(
  key : FixedArray[Byte],
  counter : Int,
  nonce : FixedArray[Byte],
  out : FixedArray[Byte],
  out_offset : Int) -> Unit {
  let state : FixedArray[UInt32] = FixedArray::make(16, 0U)
  for i = 0; i < 4; i = i + 1 {
    state[i] = load_u32_le(sigma, i * 4)
  }
  for i = 0; i < 8; i = i + 1 {
    state[4 + i] = load_u32_le(key, i * 4)
  }
  state[12] = counter.reinterpret_as_uint()
  for i = 0; i < 3; i = i + 1 {
    state[13 + i] = load_u32_le(nonce, i * 4)
  }
  let w : FixedArray[UInt32] = FixedArray::make(16, 0U)
  for i = 0; i < 16; i = i + 1 {
    w[i] = state[i]
  }
  for _r = 0; _r < 10; _r = _r + 1 {
    quarter_round(w, 0, 4, 8, 12)
    quarter_round(w, 1, 5, 9, 13)
    quarter_round(w, 2, 6, 10, 14)
    quarter_round(w, 3, 7, 11, 15)
    quarter_round(w, 0, 5, 10, 15)
    quarter_round(w, 1, 6, 11, 12)
    quarter_round(w, 2, 7, 8, 13)
    quarter_round(w, 3, 4, 9, 14)
  }
  for i = 0; i < 16; i = i + 1 {
    put_u32_le_f(out, out_offset + i * 4, w[i] + state[i])
  }
}

///|
/// ChaCha20 流式 XOR：in_buf[in_off.. +len) 与密钥流异或写到 out_buf[out_off..)
pub fn chacha20_xor(
  key : FixedArray[Byte],
  counter : Int,
  nonce : FixedArray[Byte],
  in_buf : FixedArray[Byte],
  in_off : Int,
  len : Int,
  out_buf : FixedArray[Byte],
  out_off : Int) -> Unit {
  let block : FixedArray[Byte] = FixedArray::make(64, b'\x00')
  let mut p = 0
  let mut ctr = counter
  while p < len {
    chacha20_block(key, ctr, nonce, block, 0)
    let n = if len - p < 64 { len - p } else { 64 }
    for i = 0; i < n; i = i + 1 {
      out_buf[out_off + p + i] = in_buf[in_off + p + i] ^ block[i]
    }
    p += n
    ctr += 1
  }
}

// Poly1305: 5x26-bit limbs (poly1305-donna-32 style)

///|
fn poly_unpack(m : FixedArray[Byte], off : Int, h : FixedArray[UInt64]) -> Unit {
  h[0] = (m[off].to_int().reinterpret_as_uint() |
    (m[off + 1].to_int().reinterpret_as_uint() << 8) |
    (m[off + 2].to_int().reinterpret_as_uint() << 16) |
    (m[off + 3].to_int().reinterpret_as_uint() << 24)).to_uint64() &
    0x3ffffffUL
  h[1] = (((m[off + 3].to_int().reinterpret_as_uint()) |
    (m[off + 4].to_int().reinterpret_as_uint() << 8) |
    (m[off + 5].to_int().reinterpret_as_uint() << 16) |
    (m[off + 6].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 2) &
    0x3ffffffUL
  h[2] = (((m[off + 6].to_int().reinterpret_as_uint()) |
    (m[off + 7].to_int().reinterpret_as_uint() << 8) |
    (m[off + 8].to_int().reinterpret_as_uint() << 16) |
    (m[off + 9].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 4) &
    0x3ffffffUL
  h[3] = (((m[off + 9].to_int().reinterpret_as_uint()) |
    (m[off + 10].to_int().reinterpret_as_uint() << 8) |
    (m[off + 11].to_int().reinterpret_as_uint() << 16) |
    (m[off + 12].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 6) &
    0x3ffffffUL
  h[4] = (((m[off + 12].to_int().reinterpret_as_uint()) |
    (m[off + 13].to_int().reinterpret_as_uint() << 8) |
    (m[off + 14].to_int().reinterpret_as_uint() << 16) |
    (m[off + 15].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 8)
}

///|
fn poly_propagate(h : FixedArray[UInt64]) -> Unit {
  let mut c = h[1] >> 26
  h[1] = h[1] & 0x3ffffffUL
  h[2] = h[2] + c
  c = h[2] >> 26
  h[2] = h[2] & 0x3ffffffUL
  h[3] = h[3] + c
  c = h[3] >> 26
  h[3] = h[3] & 0x3ffffffUL
  h[4] = h[4] + c
  c = h[4] >> 26
  h[4] = h[4] & 0x3ffffffUL
  h[0] = h[0] + (c * 5UL)
  c = h[0] >> 26
  h[0] = h[0] & 0x3ffffffUL
  h[1] = h[1] + c
}

///|
/// 完整进位传播：循环到所有段都落在 26 位内（最多 3 轮）
/// 2^130 ≡ 5 (mod 2^130-5)，故第 4 段的溢出以 ×5 回到第 0 段
fn poly_propagate_full(h : FixedArray[UInt64]) -> Unit {
  for _round = 0; _round < 3; _round = _round + 1 {
    let c1 = h[1] >> 26
    h[1] = h[1] & 0x3ffffffUL
    h[2] = h[2] + c1
    let c2 = h[2] >> 26
    h[2] = h[2] & 0x3ffffffUL
    h[3] = h[3] + c2
    let c3 = h[3] >> 26
    h[3] = h[3] & 0x3ffffffUL
    h[4] = h[4] + c3
    let c4 = h[4] >> 26
    h[4] = h[4] & 0x3ffffffUL
    h[0] = h[0] + (c4 * 5UL)
    let c0 = h[0] >> 26
    h[0] = h[0] & 0x3ffffffUL
    h[1] = h[1] + c0
  }
}

///|
/// h = h * r (mod 2^130-5)；h 假定已按段规约（< 2^130）
fn poly_mul(h : FixedArray[UInt64], r : FixedArray[UInt64]) -> Unit {
  let d0 = h[0] * r[0] + h[1] * (5UL * r[4]) + h[2] * (5UL * r[3]) + h[3] * (5UL * r[2]) + h[4] * (5UL * r[1])
  let d1 = h[0] * r[1] + h[1] * r[0] + h[2] * (5UL * r[4]) + h[3] * (5UL * r[3]) + h[4] * (5UL * r[2])
  let d2 = h[0] * r[2] + h[1] * r[1] + h[2] * r[0] + h[3] * (5UL * r[4]) + h[4] * (5UL * r[3])
  let d3 = h[0] * r[3] + h[1] * r[2] + h[2] * r[1] + h[3] * r[0] + h[4] * (5UL * r[4])
  let d4 = h[0] * r[4] + h[1] * r[3] + h[2] * r[2] + h[3] * r[1] + h[4] * r[0]
  h[0] = d0
  h[1] = d1
  h[2] = d2
  h[3] = d3
  h[4] = d4
  poly_propagate_full(h)
}

///|
/// 16 字节数据块解包为 5×26 位 limbs（小端）
fn poly_unpack16(m : FixedArray[Byte], off : Int, h : FixedArray[UInt64]) -> Unit {
  h[0] = (m[off].to_int().reinterpret_as_uint() |
    (m[off + 1].to_int().reinterpret_as_uint() << 8) |
    (m[off + 2].to_int().reinterpret_as_uint() << 16) |
    (m[off + 3].to_int().reinterpret_as_uint() << 24)).to_uint64() &
    0x3ffffffUL
  h[1] = (((m[off + 3].to_int().reinterpret_as_uint()) |
    (m[off + 4].to_int().reinterpret_as_uint() << 8) |
    (m[off + 5].to_int().reinterpret_as_uint() << 16) |
    (m[off + 6].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 2) &
    0x3ffffffUL
  h[2] = (((m[off + 6].to_int().reinterpret_as_uint()) |
    (m[off + 7].to_int().reinterpret_as_uint() << 8) |
    (m[off + 8].to_int().reinterpret_as_uint() << 16) |
    (m[off + 9].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 4) &
    0x3ffffffUL
  h[3] = (((m[off + 9].to_int().reinterpret_as_uint()) |
    (m[off + 10].to_int().reinterpret_as_uint() << 8) |
    (m[off + 11].to_int().reinterpret_as_uint() << 16) |
    (m[off + 12].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 6) &
    0x3ffffffUL
  h[4] = (((m[off + 12].to_int().reinterpret_as_uint()) |
    (m[off + 13].to_int().reinterpret_as_uint() << 8) |
    (m[off + 14].to_int().reinterpret_as_uint() << 16) |
    (m[off + 15].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 8)
}

///|
/// Poly1305：32 字节密钥（r||s），返回 16 字节标签
pub fn poly1305(
  key : FixedArray[Byte],
  msg : FixedArray[Byte],
  msg_off : Int,
  msg_len : Int) -> Bytes {
  // r = key[0:16]（clamp），s = key[16:32]
  let r : FixedArray[UInt64] = FixedArray::make(5, 0UL)
  r[0] = ((key[0].to_int().reinterpret_as_uint() |
    (key[1].to_int().reinterpret_as_uint() << 8) |
    (key[2].to_int().reinterpret_as_uint() << 16) |
    (key[3].to_int().reinterpret_as_uint() << 24)).to_uint64()) &
    0x3ffffffUL
  r[1] = (((key[3].to_int().reinterpret_as_uint()) |
    (key[4].to_int().reinterpret_as_uint() << 8) |
    (key[5].to_int().reinterpret_as_uint() << 16) |
    (key[6].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 2) &
    0x3ffff03UL
  r[2] = (((key[6].to_int().reinterpret_as_uint()) |
    (key[7].to_int().reinterpret_as_uint() << 8) |
    (key[8].to_int().reinterpret_as_uint() << 16) |
    (key[9].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 4) &
    0x3ffc0ffUL
  r[3] = (((key[9].to_int().reinterpret_as_uint()) |
    (key[10].to_int().reinterpret_as_uint() << 8) |
    (key[11].to_int().reinterpret_as_uint() << 16) |
    (key[12].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 6) &
    0x3f03fffUL
  r[4] = (((key[12].to_int().reinterpret_as_uint()) |
    (key[13].to_int().reinterpret_as_uint() << 8) |
    (key[14].to_int().reinterpret_as_uint() << 16) |
    (key[15].to_int().reinterpret_as_uint() << 24)).to_uint64() >> 8) &
    0x00fffffUL
  let h : FixedArray[UInt64] = FixedArray::make(5, 0UL)
  let b : FixedArray[UInt64] = FixedArray::make(5, 0UL)
  let mut off = msg_off
  let end = msg_off + msg_len
  while off < end {
    let n = if end - off < 16 { end - off } else { 16 }
    // m[off..off+16) 补零后解包
    let blk : FixedArray[Byte] = FixedArray::make(16, b'\x00')
    for i = 0; i < n; i = i + 1 {
      blk[i] = msg[off + i]
    }
    poly_unpack16(blk, 0, b)
    // 加 1<<(8n)：bit 8n 处置位（n<=16 → 8n<=128）
    let bit = n * 8
    b[bit / 26] = b[bit / 26] + (1UL << (bit % 26))
    // h = h + b
    for i = 0; i < 5; i = i + 1 {
      h[i] = h[i] + b[i]
    }
    poly_propagate_full(h)
    // h = h * r mod (2^130-5)
    poly_mul(h, r)
    off += n
  }
  poly_propagate_full(h)
  // h < 2^130；若 h >= 2^130-5 则减去（g 技巧：g = h + 5 - 2^130）
  let g : FixedArray[UInt64] = FixedArray::make(5, 0UL)
  g[0] = h[0] + 5UL
  let cg0 = g[0] >> 26
  g[0] = g[0] & 0x3ffffffUL
  g[1] = h[1] + cg0
  let cg1 = g[1] >> 26
  g[1] = g[1] & 0x3ffffffUL
  g[2] = h[2] + cg1
  let cg2 = g[2] >> 26
  g[2] = g[2] & 0x3ffffffUL
  g[3] = h[3] + cg2
  let cg3 = g[3] >> 26
  g[3] = g[3] & 0x3ffffffUL
  g[4] = h[4] + cg3
  // 若 g 溢出到 bit 130（第 4 段 bit 26 以上），说明 h >= 2^130-5，取 g
  let mut sel_g = false
  if g[4] >> 26 != 0UL {
    sel_g = true
    g[4] = g[4] & 0x3ffffffUL
  }
  let f0 = if sel_g { g[0] } else { h[0] }
  let f1 = if sel_g { g[1] } else { h[1] }
  let f2 = if sel_g { g[2] } else { h[2] }
  let f3 = if sel_g { g[3] } else { h[3] }
  let f4 = if sel_g { g[4] } else { h[4] }
  // 加 s（key[16:32]）：纯 130 位加法，不做 mod-p 归约（输出只取低 128 位）
  let sbytes : FixedArray[Byte] = FixedArray::make(16, b'\x00')
  for i = 0; i < 16; i = i + 1 {
    sbytes[i] = key[16 + i]
  }
  let s : FixedArray[UInt64] = FixedArray::make(5, 0UL)
  poly_unpack16(sbytes, 0, s)
  h[0] = f0 + s[0]
  h[1] = f1 + s[1]
  h[2] = f2 + s[2]
  h[3] = f3 + s[3]
  h[4] = f4 + s[4]
  // 段内进位（只传播，不做 *5 回卷：低 128 位不受 bit 128 以上影响）
  let cs0 = h[0] >> 26
  h[0] = h[0] & 0x3ffffffUL
  h[1] = h[1] + cs0
  let cs1 = h[1] >> 26
  h[1] = h[1] & 0x3ffffffUL
  h[2] = h[2] + cs1
  let cs2 = h[2] >> 26
  h[2] = h[2] & 0x3ffffffUL
  h[3] = h[3] + cs2
  let cs3 = h[3] >> 26
  h[3] = h[3] & 0x3ffffffUL
  h[4] = h[4] + cs3
  // 拼回 17 字节小端（130 位）后取低 16 字节
  let out : FixedArray[Byte] = FixedArray::make(17, b'\x00')
  for limb = 0; limb < 5; limb = limb + 1 {
    for k = 0; k < 26; k = k + 1 {
      let bit = limb * 26 + k
      if bit < 136 {
        let shifted = h[limb] >> k
        if (shifted & 1UL) == 1UL {
          out[bit / 8] = out[bit / 8] | (1 << (bit % 8)).to_byte()
        }
      }
    }
  }
  let result : FixedArray[Byte] = FixedArray::make(16, b'\x00')
  for i = 0; i < 16; i = i + 1 {
    result[i] = out[i]
  }
  Bytes::from_array(result)
}

///|
/// FixedArray[Byte] → Bytes
pub fn fa_to_bytes(arr : FixedArray[Byte]) -> Bytes {
  Bytes::from_array(arr)
}

///|
/// FixedArray 头部转 Bytes（utf8 解码用）
pub fn fa_to_bytes_or_copy(arr : FixedArray[Byte]) -> Bytes {
  Bytes::from_array(arr)
}

///|
/// Bytes → FixedArray[Byte]（拷贝，末尾留 slack 字节）
pub fn bytes_to_fa(data : Bytes, offset : Int, len : Int, slack : Int) -> FixedArray[Byte] {
  let n = if len < 0 { 0 } else { len }
  let buf : FixedArray[Byte] = FixedArray::make(n + slack, b'\x00')
  for i = 0; i < n; i = i + 1 {
    buf[i] = data[offset + i]
  }
  buf
}
