///|
///|
///|
///|
fn from_hex_local(s : String) -> FixedArray[Byte] {
  let n = s.length() / 2
  let out : FixedArray[Byte] = FixedArray::make(n, b'\x00')
  let bytes = @utf8.encode(s)
  let mut v = 0
  let mut idx = 0
  for i = 0; i < n * 2; i = i + 1 {
    let c = bytes[i].to_int()
    let d = if c >= 48 && c <= 57 { c - 48 } else if c >= 97 && c <= 102 { c - 87 } else { c - 55 }
    if i % 2 == 0 {
      v = d * 16
    } else {
      out[idx] = (v + d).to_byte()
      idx += 1
    }
  }
  out
}

///|
test "chacha20 块密钥流 RFC 8439 §2.3.2" {
  let key = @ssh.from_hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
  let nonce = @ssh.from_hex("000000090000004a00000000")
  let block : FixedArray[Byte] = FixedArray::make(64, b'\x00')
  @ssh.chacha20_block(key, 1, nonce, block, 0)
  inspect(@ssh.hex_of_fa(block, 64), content=
    "10f1e7e4d13b5915500fdd1fa32071c4c7d1f4c733c068030422aa9ac3d46c4ed2826446079faa0914c2d705d98b02a2b5129cd1de164eb9cbd083e8a2503c4e")
}

///|
test "chacha20 加密 RFC 8439 §2.4.2" {
  let key = @ssh.from_hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
  let nonce = @ssh.from_hex("000000000000004a00000000")
  let pt = @utf8.encode("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.")
  let pt_fa = FixedArray::make(pt.length(), b'\x00')
  for i = 0; i < pt.length(); i = i + 1 {
    pt_fa[i] = pt[i]
  }
  let ct : FixedArray[Byte] = FixedArray::make(pt.length(), b'\x00')
  @ssh.chacha20_xor(key, 1, nonce, pt_fa, 0, pt.length(), ct, 0)
  inspect(@ssh.hex_of_fa(ct, pt.length()), content=
    "6e2e359a2568f98041ba0728dd0d6981e97e7aec1d4360c20a27afccfd9fae0bf91b65c5524733ab8f593dabcd62b3571639d624e65152ab8f530c359f0861d807ca0dbf500d6a6156a38e088a22b65e52bc514d16ccf806818ce91ab77937365af90bbf74a35be6b40b8eedf2785e42874d")
}

///|
test "poly1305 RFC 8439 §2.5.2" {
  let key = @ssh.from_hex("85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b")
  let msg = @utf8.encode("Cryptographic Forum Research Group")
  let msg_fa = FixedArray::make(msg.length(), b'\x00')
  for i = 0; i < msg.length(); i = i + 1 {
    msg_fa[i] = msg[i]
  }
  let tag = @ssh.poly1305(key, msg_fa, 0, msg.length())
  inspect(@ssh.hex_of(tag), content="a8061dc1305136c6c22b8baf0c0127a9")
}

///|
test "chacha20 seq3 nonce 会话对照" {
  // 真实会话数据：header key、seq=3、counter=0
  let key = @ssh.from_hex("c7ffbd2f988f54c4f80021d7ce74655f7b26d1bcf7f98070026605a2333046ac")
  let nonce = @ssh.from_hex("000000000000000000000003")
  let block : FixedArray[Byte] = FixedArray::make(64, b'\x00')
  @ssh.chacha20_block(key, 0, nonce, block, 0)
  inspect(@ssh.hex_of_fa(block, 64), content=
    "84a56f5e86ae48b21b60af53f6a0734cff22ef491c099f6d5c56a4ed922f5e12576aaa0b77aac4231a782803ddfee817884f2d158cc5cfa83607b825ae69a85c")
}

///|
test "nonce_for seq=3" {
  let nonce : FixedArray[Byte] = FixedArray::make(12, b'\x00')
  @ssh.nonce_for(3, nonce)
  inspect(@ssh.hex_of_fa(nonce, 12), content="000000000000000000000003")
}
