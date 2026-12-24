///|
///|
test "sha256 空串" {
  let h = @ssh.sha256(Bytes::make(0, b'\x00'), 0, 0)
  inspect(@ssh.hex_of(h), content="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
}

///|
test "sha256 abc" {
  let data = @utf8.encode("abc")
  let h = @ssh.sha256(data, 0, data.length())
  inspect(@ssh.hex_of(h), content="ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
}

///|
test "sha256 56 字节（边界：remain == 56 走两块）" {
  let data = @utf8.encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")
  let h = @ssh.sha256(data, 0, data.length())
  inspect(@ssh.hex_of(h), content="248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1")
}

///|
test "sha256 1000000 个 a" {
  let data = FixedArray::make(1000000, 'a'.to_int().to_byte())
  let h = @ssh.sha256(@ssh.bytes_of_fa(data), 0, 1000000)
  inspect(@ssh.hex_of(h), content="cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0")
}

///|
test "hmac_sha256 RFC 4231 Test 1" {
  let key = FixedArray::make(20, (0x0b).to_byte())
  let data = @utf8.encode("Hi There")
  let h = @ssh.hmac_sha256(@ssh.bytes_of_fa(key), 20, data, data.length())
  inspect(@ssh.hex_of(h), content="b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7")
}

///|
test "hmac_sha256 RFC 4231 Test 2" {
  let key = @utf8.encode("Jefe")
  let data = @utf8.encode("what do ya want for nothing?")
  let h = @ssh.hmac_sha256(key, key.length(), data, data.length())
  inspect(@ssh.hex_of(h), content="5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843")
}
