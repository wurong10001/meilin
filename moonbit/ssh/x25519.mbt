///|
/// X25519（RFC 7748）—— curve25519-sha256 密钥交换的标量乘法
///
/// 域实现：10 段 × 26 位（一致性表示），元素 = Σ h_i · 2^(26i) mod p，
/// p = 2^255 - 19。段值允许暂时超过 26 位，由 carry 归并。
/// Montgomery ladder 按 RFC 7748 §5 实现。
///
/// 接口（字节序均为小端 32 字节）：
///   x25519(out, scalar, u)    —— X25519(scalar, u)
///   x25519_base(out, scalar)  —— X25519(scalar, basepoint 9)，用于生成密钥对
///
/// 安全性说明：常时间性依赖 MoonBit 编译器行为，本实现未做刻意防护，
/// 用于一次性 SSH 握手（每会话私钥仅使用一次），可接受。

///|
type Fe = FixedArray[Int64]

///|
fn fe_zero() -> Fe {
  FixedArray::make(10, 0L)
}

///|
fn fe_one() -> Fe {
  let h : Fe = FixedArray::make(10, 0L)
  h[0] = 1L
  h
}

///|
fn fe_from_bytes(bytes : FixedArray[Byte], offset : Int) -> Fe {
  // 小端 32 字节 → 10×26 位 limbs（位逐取）
  let h : Fe = FixedArray::make(10, 0L)
  for limb = 0; limb < 10; limb = limb + 1 {
    for k = 0; k < 26; k = k + 1 {
      let bit = limb * 26 + k
      if bit < 255 {
        let byte_idx = bit / 8
        if (((bytes[offset + byte_idx].to_int() >> (bit % 8)) & 1) == 1) {
          h[limb] = h[limb] + (1L << k)
        }
      }
    }
  }
  h
}

///|
/// 进位归并：段压到 [0, 2^26)，顶段溢出按 2^260 ≡ 608 (mod p) 折回
/// 多趟进位保证大乘积中间值（可达 2^57 一段）也能完全归并
fn fe_carry(h : Fe) -> Unit {
  // 循环到顶段不再溢出为止（每趟后 h[0] 的 608·c 增量由下一趟处理）
  let mut stable = false
  while !stable {
    let mut c = 0L
    for i = 0; i < 10; i = i + 1 {
      let v = h[i] + c
      c = v >> 26
      h[i] = v & 0x3ffffffL
    }
    h[0] = h[0] + 608L * c
    stable = c == 0L
  }
}

///|
fn fe_add(h : Fe, f : Fe, g : Fe) -> Unit {
  for i = 0; i < 10; i = i + 1 {
    h[i] = f[i] + g[i]
  }
  fe_carry(h)
}

///|
fn fe_sub(h : Fe, f : Fe, g : Fe) -> Unit {
  // 有符号段直接相减；fe_carry 用模 2^26 归并（负值给出 [0, 2^26) 表示，值 mod p 不变）
  for i = 0; i < 10; i = i + 1 {
    h[i] = f[i] - g[i]
  }
  fe_carry(h)
}

///|
/// 从第 k 段开始进位归并（用于折回项逐步吸收，避免 Int64 溢出）
fn fe_carry_from(h : Fe, k : Int) -> Unit {
  let mut i = k
  let mut c = 0L
  while i < 10 {
    let v = h[i] + c
    c = v >> 26
    h[i] = v & 0x3ffffffL
    i += 1
  }
  h[0] = h[0] + 608L * c
  if h[0] >> 26 != 0L {
    fe_carry_from(h, 0)
  }
}

fn fe_mul(h : Fe, f : Fe, g : Fe) -> Unit {
  // 直接项（i+j < 10）：每段最多 10 项 × 2^52，Int64 承载
  let r : Fe = FixedArray::make(10, 0L)
  for i = 0; i < 10; i = i + 1 {
    for j = 0; j < 10; j = j + 1 {
      if i + j < 10 {
        r[i + j] = r[i + j] + f[i] * g[j]
      }
    }
  }
  for i = 0; i < 10; i = i + 1 {
    h[i] = r[i]
  }
  fe_carry(h)
  // 折回项（i+j >= 10）：2^{26·(i+j)} = 2^260·2^{26·(i+j-10)} ≡ 608·2^{26·(i+j-10)}
  for i = 0; i < 10; i = i + 1 {
    for j = 0; j < 10; j = j + 1 {
      if i + j >= 10 {
        h[i + j - 10] = h[i + j - 10] + 608L * f[i] * g[j]
        fe_carry_from(h, i + j - 10)
      }
    }
  }
}

///|
fn fe_sq(h : Fe, f : Fe) -> Unit {
  fe_mul(h, f, f)
}

///|
fn fe_mul_small(h : Fe, f : Fe, s : Int64) -> Unit {
  for i = 0; i < 10; i = i + 1 {
    h[i] = f[i] * s
  }
  fe_carry(h)
}

///|
fn fe_copy(dst : Fe, src : Fe) -> Unit {
  for i = 0; i < 10; i = i + 1 {
    dst[i] = src[i]
  }
}

///|
fn fe_cswap(swap : Bool, a : Fe, b : Fe) -> Unit {
  let m = if swap { 0x3ffffffL } else { 0L }
  for i = 0; i < 10; i = i + 1 {
    let t = (a[i] ^ b[i]) & m
    a[i] = a[i] ^ t
    b[i] = b[i] ^ t
  }
}

///|
/// p = 2^255 - 19 的 33 字节小端表示
fn p_bytes() -> FixedArray[Byte] {
  let p : FixedArray[Byte] = FixedArray::make(33, b'\x00')
  // p = 0x7ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed
  for i = 0; i < 32; i = i + 1 {
    p[i] = (0xff).to_byte()
  }
  p[0] = (0xed).to_byte()
  p[31] = (0x7f).to_byte()
  p
}

/// 33 字节无符号比较：b >= p
fn ge_p(b : FixedArray[Byte]) -> Bool {
  let p = p_bytes()
  // 最高字节非零必然 >= p
  if b[32] != 0 {
    return true
  }
  for i = 31; i >= 0; i = i - 1 {
    if b[i] != p[i] {
      return b[i].to_int() > p[i].to_int()
    }
  }
  true // 相等
}

/// 33 字节大数减 p（结果 < 2^260，不会下溢：仅在 ge_p 为真时调用）
fn sub_p(b : FixedArray[Byte]) -> Unit {
  let p = p_bytes()
  let mut borrow = 0
  for i = 0; i < 33; i = i + 1 {
    let v = b[i].to_int() - p[i].to_int() - borrow
    if v < 0 {
      b[i] = (v + 256).to_byte()
      borrow = 1
    } else {
      b[i] = v.to_byte()
      borrow = 0
    }
  }
}

fn fe_to_bytes(h : Fe, out : FixedArray[Byte], out_off : Int) -> Unit {
  fe_carry(h)
  // 展开为 33 字节（值 < 2^260）
  let b : FixedArray[Byte] = FixedArray::make(33, b'\x00')
  for limb = 0; limb < 10; limb = limb + 1 {
    for k = 0; k < 26; k = k + 1 {
      let bit = limb * 26 + k
      if bit < 260 {
        if (((h[limb] >> k) & 1L) == 1L) {
          b[bit / 8] = b[bit / 8] | (1 << (bit % 8)).to_byte()
        }
      }
    }
  }
  // 归约 mod p（最多 32 次，循环提前退出）
  for _i = 0; _i < 32; _i = _i + 1 {
    if ge_p(b) {
      sub_p(b)
    } else {
      break
    }
  }
  for i = 0; i < 32; i = i + 1 {
    out[out_off + i] = b[i]
  }
  out[out_off + 31] = out[out_off + 31] & (0x7f).to_byte()
}

///|
fn fe_pow22523(out : Fe, h : Fe) -> Unit {
  // h^(p-2)，p-2 = 2^255 - 21；二进制平方-乘法（255 轮）
  // 指数位（从高到低）：0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeb
  let res : Fe = fe_one()
  let base : Fe = FixedArray::make(10, 0L)
  fe_copy(base, h)
  // 从 bit 254 到 bit 0
  for t = 254; t >= 0; t = t - 1 {
    let sq : Fe = FixedArray::make(10, 0L)
    fe_sq(sq, res)
    fe_copy(res, sq)
    // 指数第 t 位
    // 0x7ff...feb 的第 t 位
    let bit = exponent_bit(t)
    if bit {
      let mu : Fe = FixedArray::make(10, 0L)
      fe_mul(mu, res, base)
      fe_copy(res, mu)
    }
  }
  fe_copy(out, res)
}

///|
fn exponent_bit(t : Int) -> Bool {
  // p-2 = 2^255 - 21 = 0x7FF…FFEB；0xEB = 235 → 低字节位集 {0,1,3,5,6,7}
  // 即 bit 2 与 bit 4 为 0，bit 5..254 全 1
  if t >= 5 {
    true
  } else if t == 2 {
    false
  } else if t == 4 {
    false
  } else {
    true
  }
}

///|
/// X25519(scalar, u)：out 32 字节，scalar/u 32 字节小端
pub fn x25519(
  out : FixedArray[Byte],
  out_off : Int,
  scalar : FixedArray[Byte],
  scalar_off : Int,
  u : FixedArray[Byte],
  u_off : Int) -> Unit {
  // clamp 标量
  let k : FixedArray[Byte] = FixedArray::make(32, b'\x00')
  for i = 0; i < 32; i = i + 1 {
    k[i] = scalar[scalar_off + i]
  }
  k[0] = k[0] & (0xf8).to_byte()
  k[31] = k[31] & (0x7f).to_byte()
  k[31] = k[31] | (0x40).to_byte()
  let x1 : Fe = fe_from_bytes(u, u_off)
  let x2 : Fe = fe_one()
  let z2 : Fe = fe_zero()
  let x3 : Fe = FixedArray::make(10, 0L)
  fe_copy(x3, x1)
  let z3 : Fe = fe_one()
  let swap : FixedArray[Bool] = FixedArray::make(1, false)
  for t = 254; t >= 0; t = t - 1 {
    let k_t = ((k[t / 8].to_int() >> (t % 8)) & 1)
    let do_swap = k_t == 1
    // swap ^= k_t
    if do_swap {
      swap[0] = !swap[0]
    }
    fe_cswap(swap[0], x2, x3)
    fe_cswap(swap[0], z2, z3)
    // swap = k_t（RFC 7748 的常时间重置）
    swap[0] = do_swap
    let a : Fe = FixedArray::make(10, 0L)
    fe_add(a, x2, z2)
    let aa : Fe = FixedArray::make(10, 0L)
    fe_sq(aa, a)
    let b : Fe = FixedArray::make(10, 0L)
    fe_sub(b, x2, z2)
    let bb : Fe = FixedArray::make(10, 0L)
    fe_sq(bb, b)
    let e : Fe = FixedArray::make(10, 0L)
    fe_sub(e, aa, bb)
    let c : Fe = FixedArray::make(10, 0L)
    fe_add(c, x3, z3)
    let d : Fe = FixedArray::make(10, 0L)
    fe_sub(d, x3, z3)
    let da : Fe = FixedArray::make(10, 0L)
    fe_mul(da, d, a)
    let cb : Fe = FixedArray::make(10, 0L)
    fe_mul(cb, c, b)
    let x3n : Fe = FixedArray::make(10, 0L)
    fe_add(x3n, da, cb)
    let x3sq : Fe = FixedArray::make(10, 0L)
    fe_sq(x3sq, x3n)
    fe_copy(x3, x3sq)
    let dx : Fe = FixedArray::make(10, 0L)
    fe_sub(dx, da, cb)
    let dxsq : Fe = FixedArray::make(10, 0L)
    fe_sq(dxsq, dx)
    let z3n : Fe = FixedArray::make(10, 0L)
    fe_mul(z3n, dxsq, x1)
    fe_copy(z3, z3n)
    let x2n : Fe = FixedArray::make(10, 0L)
    fe_mul(x2n, aa, bb)
    fe_copy(x2, x2n)
    let a24e : Fe = FixedArray::make(10, 0L)
    fe_mul_small(a24e, e, 121665L)
    let a24ep : Fe = FixedArray::make(10, 0L)
    fe_add(a24ep, aa, a24e)
    let z2n : Fe = FixedArray::make(10, 0L)
    fe_mul(z2n, e, a24ep)
    fe_copy(z2, z2n)
  }
  fe_cswap(swap[0], x2, x3)
  fe_cswap(swap[0], z2, z3)
  // 结果 = x2 * z2^(p-2)
  let zinv : Fe = FixedArray::make(10, 0L)
  fe_pow22523(zinv, z2)
  let fin : Fe = FixedArray::make(10, 0L)
  fe_mul(fin, x2, zinv)
  fe_to_bytes(fin, out, out_off)
}

///|
/// X25519(scalar, 基点 9)：用于生成密钥对
pub fn x25519_base(
  out : FixedArray[Byte],
  out_off : Int,
  scalar : FixedArray[Byte],
  scalar_off : Int) -> Unit {
  let base : FixedArray[Byte] = FixedArray::make(32, b'\x00')
  base[0] = (9).to_byte()
  x25519(out, out_off, scalar, scalar_off, base, 0)
}

///|
/// 测试辅助：两个 32 字节小端整数 mod p 相乘，返回十六进制（仅供联调）
pub fn test_fe_mul_hex(a_hex : String, b_hex : String) -> String {
  let a = from_hex(a_hex)
  let b = from_hex(b_hex)
  let fa = fe_from_bytes(a, 0)
  let fb = fe_from_bytes(b, 0)
  let fc : Fe = FixedArray::make(10, 0L)
  fe_mul(fc, fa, fb)
  let out : FixedArray[Byte] = FixedArray::make(32, b'\x00')
  fe_to_bytes(fc, out, 0)
  hex_of_fa(out, 32)
}

///|
/// 测试辅助：模 p 求逆自检 z * z^(p-2) = 1
pub fn test_fe_invert_roundtrip_hex(z_hex : String) -> String {
  let fz = fe_from_bytes(from_hex(z_hex), 0)
  let zinv : Fe = FixedArray::make(10, 0L)
  fe_pow22523(zinv, fz)
  let prod : Fe = FixedArray::make(10, 0L)
  fe_mul(prod, fz, zinv)
  let out : FixedArray[Byte] = FixedArray::make(32, b'\x00')
  fe_to_bytes(prod, out, 0)
  hex_of_fa(out, 32)
}

pub fn test_fe_invert_hex(z_hex : String) -> String {
  let z = from_hex(z_hex)
  let fz = fe_from_bytes(z, 0)
  let zinv : Fe = FixedArray::make(10, 0L)
  fe_pow22523(zinv, fz)
  let prod : Fe = FixedArray::make(10, 0L)
  fe_mul(prod, fz, zinv)
  let out : FixedArray[Byte] = FixedArray::make(32, b'\x00')
  fe_to_bytes(prod, out, 0)
  hex_of_fa(out, 32)
}

///|
pub fn test_fe_add_hex(a_hex : String, b_hex : String) -> String {
  let a = from_hex(a_hex)
  let b = from_hex(b_hex)
  let fa = fe_from_bytes(a, 0)
  let fb = fe_from_bytes(b, 0)
  let fc : Fe = FixedArray::make(10, 0L)
  fe_add(fc, fa, fb)
  let out : FixedArray[Byte] = FixedArray::make(32, b'\x00')
  fe_to_bytes(fc, out, 0)
  hex_of_fa(out, 32)
}

///|
pub fn test_fe_dump(a_hex : String) -> String {
  let a = from_hex(a_hex)
  let fa = fe_from_bytes(a, 0)
  let buf = @buffer.new()
  for i = 0; i < 10; i = i + 1 {
    if i > 0 {
      buf.write_char_utf8(',')
    }
    let s = fa[i].to_string()
    buf.write_string_utf8(s)
  }
  @utf8.decode_lossy(buf.to_bytes()[:])
}

///|
pub fn test_fe_mul_dump(a_hex : String, b_hex : String) -> String {
  let fa = fe_from_bytes(from_hex(a_hex), 0)
  let fb = fe_from_bytes(from_hex(b_hex), 0)
  let fc : Fe = FixedArray::make(10, 0L)
  fe_mul(fc, fa, fb)
  let buf = @buffer.new()
  for i = 0; i < 10; i = i + 1 {
    if i > 0 {
      buf.write_char_utf8(',')
    }
    buf.write_string_utf8(fc[i].to_string())
  }
  @utf8.decode_lossy(buf.to_bytes()[:])
}

///|
pub fn test_fe_reduce_hex(a_hex : String) -> String {
  let fa = fe_from_bytes(from_hex(a_hex), 0)
  let out : FixedArray[Byte] = FixedArray::make(32, b'\x00')
  fe_to_bytes(fa, out, 0)
  hex_of_fa(out, 32)
}
