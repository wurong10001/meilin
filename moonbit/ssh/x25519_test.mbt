///|
fn empty32() -> FixedArray[Byte] {
  FixedArray::make(32, b'\x00')
}

///|
test "x25519 RFC 7748 §6.1 vector 1" {
  let scalar = @ssh.from_hex("a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4")
  let u = @ssh.from_hex("e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c")
  let out = empty32()
  @ssh.x25519(out, 0, scalar, 0, u, 0)
  inspect(@ssh.hex_of_fa(out, 32), content=
    "c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552")
}

///|
test "x25519 RFC 7748 §6.1 vector 2" {
  let scalar = @ssh.from_hex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a")
  let u = @ssh.from_hex("0900000000000000000000000000000000000000000000000000000000000000")
  let out = empty32()
  @ssh.x25519(out, 0, scalar, 0, u, 0)
  inspect(@ssh.hex_of_fa(out, 32), content=
    "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a")
}

///|
test "x25519 基点乘（生成密钥对用）" {
  let scalar = @ssh.from_hex("a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4")
  let out = empty32()
  @ssh.x25519_base(out, 0, scalar, 0)
  inspect(@ssh.hex_of_fa(out, 32), content=
    "1c9fd88f45606d932a80c71824ae151d15d73e77de38e8e000852e614fae7019")
}

///|
test "x25519 随机向量" {
  let scalar = @ssh.from_hex("486d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a77076d0a7318a")
  let u = @ssh.from_hex("5ac1f8b7e54e2a2a2a2b3b1b4a0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e")
  let out = empty32()
  @ssh.x25519(out, 0, scalar, 0, u, 0)
  inspect(@ssh.hex_of_fa(out, 32), content=
    "a32e716d090c3d4cd715141cec14149a6604425230f5de280674d3f641416502")
}
