///|
test "limbs 转储无值断言" {
  let p1 = "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"
  inspect(@ssh.test_fe_mul_hex(p1, p1), content=
    "0100000000000000000000000000000000000000000000000000000000000000")
}
