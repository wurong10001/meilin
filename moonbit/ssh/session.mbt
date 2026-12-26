///|
/// SSH2 客户端会话状态机（RFC 4253/4252/8731）
///
/// 架构：wasm 侧只跑协议（reactor 模式），网络由 JS 宿主驱动：
///   JS 打开字节流 → ssh_new() → 取 ssh_out() 的字节发出 →
///   收到字节 ssh_feed() → 再取 ssh_out() → 重复；ssh_data() 取通道数据。
///
/// 支持的算法组合：
///   kex: curve25519-sha256
///   host key: ssh-ed25519 / ecdsa / rsa（不校验签名，指纹级别的"信任首次"策略）
///   cipher: chacha20-poly1305@openssh.com（双向）
///   compression: none
///   认证：password
///
/// 导出（wasm ABI 与 sha1/bash 一致，Bytes 指针 + 长度在 ptr-4）：
///   ssh_new() -> Int                                    创建会话（0=失败）
///   ssh_set_user(h, Bytes, len) / password / command    会话参数
///   ssh_feed(h, Bytes, len) -> Int                      喂入传输层字节
///   ssh_out(h, FixedArray, cap) -> Int                  取出待发送字节（0=无）
///   ssh_data(h, FixedArray, cap) -> Int                 取出通道 stdout 数据
///   ssh_write(h, Bytes, len) -> Int                     写入远端 stdin
///   ssh_status(h) -> Int                                状态码
///   ssh_exit(h) -> Int                                  退出码
///   ssh_message(h, FixedArray, cap) -> Int              错误文本
///
/// 状态码：
///   0 idle  1 握手中  2 就绪/数据流中  3 已完成（EOF+exit）  4 错误  5 对端关闭

///|
const SSH_VERSION : String = "SSH-2.0-meilin_wasm_1.0"

// 状态
const ST_IDLE : Int = 0
const ST_HANDSHAKE : Int = 1
const ST_READY : Int = 2
const ST_FINISHED : Int = 3
const ST_ERROR : Int = 4
const ST_CLOSED : Int = 5
// publickey 认证：等待 JS 侧对 sigdata 签名
const ST_SIGWAIT : Int = 6

// SSH 消息号
const MSG_DISCONNECT : Int = 1
const MSG_SERVICE_REQUEST : Int = 5
const MSG_SERVICE_ACCEPT : Int = 6
const MSG_KEXINIT : Int = 20
const MSG_NEWKEYS : Int = 21
const MSG_KEX_ECDH_INIT : Int = 30
const MSG_KEX_ECDH_REPLY : Int = 31
const MSG_USERAUTH_REQUEST : Int = 50
const MSG_USERAUTH_FAILURE : Int = 51
const MSG_USERAUTH_SUCCESS : Int = 52
const MSG_GLOBAL_REQUEST : Int = 80
const MSG_CHANNEL_OPEN : Int = 90
const MSG_CHANNEL_OPEN_CONFIRMATION : Int = 91
const MSG_CHANNEL_OPEN_FAILURE : Int = 92
const MSG_CHANNEL_WINDOW_ADJUST : Int = 93
const MSG_CHANNEL_DATA : Int = 94
const MSG_CHANNEL_EXTENDED_DATA : Int = 95
const MSG_CHANNEL_EOF : Int = 96
const MSG_CHANNEL_CLOSE : Int = 97
const MSG_CHANNEL_REQUEST : Int = 98

const RECV_CAP : Int = 262144
const DATA_CAP : Int = 1048576
const MAX_PACKET : Int = 32768

///|
/// 随机数由 JS 宿主提供（wasm 无 CSPRNG）
#unsafe_skip_stub_check
#borrow(ptr)
fn host_random(ptr : FixedArray[Byte], len : Int) -> Int = "meilin_ssh" "meilin_ssh_random"

///|
struct SshSession {
  // 参数
  mut user : String
  mut password : String
  mut command : String
  // none 认证失败后已回退到 password（防死循环）
  mut auth_pw_sent : Bool
  // publickey 认证（ed25519）：JS 生成密钥对、负责签名，wasm 只组装帧
  auth_pubkey : FixedArray[Byte]
  mut auth_pubkey_len : Int
  mut auth_pk_sent : Bool
  mut sigdata : Bytes
  mut sig : Bytes
  // 状态
  mut phase : Int
  mut error : String
  // 接收队列（传输层字节）
  recv : FixedArray[Byte]
  mut recv_len : Int
  // 发送队列
  send : Buffer
  // 通道数据（远端 → 本地）
  data_buf : FixedArray[Byte]
  mut data_len : Int
  // 版本协商
  server_version : FixedArray[Byte]
  mut server_version_len : Int
  mut version_done : Bool
  // KEXINIT 负载（交换哈希输入）
  kexinit_local : FixedArray[Byte]
  mut kexinit_local_len : Int
  kexinit_remote : FixedArray[Byte]
  mut kexinit_remote_len : Int
  // 密钥与加密
  privkey : FixedArray[Byte]
  pubkey : FixedArray[Byte]
  session_id : FixedArray[Byte]
  // 调试导出用
  dbg_f : FixedArray[Byte]
  dbg_shared : FixedArray[Byte]
  dbg_hash : FixedArray[Byte]
  dbg_ks : FixedArray[Byte]
  dbg_encused : FixedArray[Byte]
  dbg_polykey : FixedArray[Byte]
  dbg_last_nonce : FixedArray[Byte]
  enc_main : FixedArray[Byte]
  enc_head : FixedArray[Byte]
  dec_main : FixedArray[Byte]
  dec_head : FixedArray[Byte]
  mut dbg_last_seq : Int
  mut dbg_last_total : Int
  mut dbg_last_plainlen : Int
  mut seq_send : Int
  mut seq_recv : Int
  mut enc_send : Bool
  mut enc_recv : Bool
  // 通道
  mut remote_chan : Int
  mut remote_window : Int
  mut exit_code : Int
  mut have_exit : Bool
  mut chan_eof : Bool
  mut chan_sent_close : Bool
  mut banner_sent : Bool
}

///|
fn new_session() -> SshSession {
  {
    user: "",
    password: "",
    command: "",
    auth_pw_sent: false,
    auth_pubkey: FixedArray::make(64, b'\x00'),
    auth_pubkey_len: 0,
    auth_pk_sent: false,
    sigdata: b"",
    sig: b"",
    phase: ST_IDLE,
    error: "",
    recv: FixedArray::make(RECV_CAP, b'\x00'),
    recv_len: 0,
    send: @buffer.new(),
    data_buf: FixedArray::make(DATA_CAP, b'\x00'),
    data_len: 0,
    server_version: FixedArray::make(256, b'\x00'),
    server_version_len: 0,
    version_done: false,
    kexinit_local: FixedArray::make(4096, b'\x00'),
    kexinit_local_len: 0,
    kexinit_remote: FixedArray::make(4096, b'\x00'),
    kexinit_remote_len: 0,
    privkey: FixedArray::make(32, b'\x00'),
    pubkey: FixedArray::make(32, b'\x00'),
    session_id: FixedArray::make(32, b'\x00'),
    dbg_f: FixedArray::make(32, b'\x00'),
    dbg_shared: FixedArray::make(32, b'\x00'),
    dbg_hash: FixedArray::make(32, b'\x00'),
    dbg_ks: FixedArray::make(512, b'\x00'),
    dbg_encused: FixedArray::make(32, b'\x00'),
    dbg_polykey: FixedArray::make(32, b'\x00'),
    dbg_last_nonce: FixedArray::make(12, b'\x00'),
    enc_main: FixedArray::make(32, b'\x00'),
    enc_head: FixedArray::make(32, b'\x00'),
    dec_main: FixedArray::make(32, b'\x00'),
    dec_head: FixedArray::make(32, b'\x00'),
    dbg_last_seq: 0,
    dbg_last_total: 0,
    dbg_last_plainlen: 0,
    seq_send: 0,
    seq_recv: 0,
    enc_send: false,
    enc_recv: false,
    remote_chan: -1,
    remote_window: 0,
    exit_code: -1,
    have_exit: false,
    chan_eof: false,
    chan_sent_close: false,
    banner_sent: false,
  }
}

///|
fn SshSession::sess_fail(self : SshSession, msg : String) -> Unit {
  if self.phase != ST_ERROR {
    self.error = msg
    self.phase = ST_ERROR
  }
}

// ---------------- 发送包构造

///|
pub fn nonce_for(seq : Int, out : FixedArray[Byte]) -> Unit {
  // nonce12 = 00 00 00 00 || seq(8 字节大端)
  // 注意：seq 最多 32 位，高 4 字节恒为 0
  // （不能写 seq >> 32：Int 是 Int32，移位量会被掩码回 0..31）
  out[0] = (0).to_byte()
  out[1] = (0).to_byte()
  out[2] = (0).to_byte()
  out[3] = (0).to_byte()
  out[4] = (0).to_byte()
  out[5] = (0).to_byte()
  out[6] = (0).to_byte()
  out[7] = (0).to_byte()
  out[8] = (seq >> 24).to_byte()
  out[9] = (seq >> 16).to_byte()
  out[10] = (seq >> 8).to_byte()
  out[11] = seq.to_byte()
}

///|
/// 发送一个消息负载：加包格式 + 加密（如已 NEWKEYS）
fn SshSession::send_packet(self : SshSession, payload : FixedArray[Byte], payload_len : Int) -> Unit {
  // 填充：块大小 8，最少 4
  // chacha20-poly1305 加密时长度字段单独加密（aadlen=4），服务器要求
  // packet_length 本身是 8 的倍数；明文包则按 4+1+payload+pad 凑 8
  let base = if self.enc_send { 1 + payload_len } else { 1 + payload_len + 4 }
  let mut pad = 8 - (base % 8)
  if pad < 4 {
    pad += 8
  }
  let total = 1 + payload_len + pad // packet_length
  let buf : FixedArray[Byte] = FixedArray::make(total, b'\x00')
  buf[0] = pad.to_byte()
  for i = 0; i < payload_len; i = i + 1 {
    buf[1 + i] = payload[i]
  }
  // 填充字节置随机（host 提供）
  let padbuf : FixedArray[Byte] = FixedArray::make(pad, b'\x00')
  let _ = host_random(padbuf, pad)
  for i = 0; i < pad; i = i + 1 {
    buf[1 + payload_len + i] = padbuf[i]
  }
  if !self.enc_send {
    buf_u32(self.send, total)
    buf_bytes(self.send, buf, 0, total)
  } else {
    // chacha20-poly1305@openssh.com
    let nonce : FixedArray[Byte] = FixedArray::make(12, b'\x00')
    nonce_for(self.seq_send, nonce)
    let enc : FixedArray[Byte] = FixedArray::make(total, b'\x00')
    let lenfield : FixedArray[Byte] = FixedArray::make(4, b'\x00')
    lenfield[0] = ((total >> 24) & 0xff).to_byte()
    lenfield[1] = ((total >> 16) & 0xff).to_byte()
    lenfield[2] = ((total >> 8) & 0xff).to_byte()
    lenfield[3] = (total & 0xff).to_byte()
    let encbody : FixedArray[Byte] = FixedArray::make(total, b'\x00')
    self.dbg_last_seq = self.seq_send
    self.dbg_last_total = total
    // 调试：记录实际使用的 header 密钥与 nonce
    for i = 0; i < 12; i = i + 1 {
      self.dbg_last_nonce[i] = nonce[i]
    }
    for i = 0; i < 32; i = i + 1 {
      self.dbg_encused[i] = self.enc_head[i]
    }
    chacha20_xor(self.enc_head, 0, nonce, lenfield, 0, 4, encbody, 0)
    // 负载用 main 密钥、counter 1
    chacha20_xor(self.enc_main, 1, nonce, buf, 0, total, enc, 0)
    let poly_key : FixedArray[Byte] = FixedArray::make(32, b'\x00')
    let zeros : FixedArray[Byte] = FixedArray::make(32, b'\x00')
    chacha20_xor(self.enc_main, 0, nonce, zeros, 0, 32, poly_key, 0)
    for i = 0; i < 32; i = i + 1 {
      self.dbg_polykey[i] = poly_key[i]
    }
    // tag 输入 = 加密后的长度字段 || 加密负载
    let aad : FixedArray[Byte] = FixedArray::make(4 + total, b'\x00')
    for i = 0; i < 4; i = i + 1 {
      aad[i] = encbody[i]
    }
    for i = 0; i < total; i = i + 1 {
      aad[4 + i] = enc[i]
    }
    let tag = poly1305(poly_key, aad, 0, 4 + total)
    buf_bytes(self.send, encbody, 0, 4)
    buf_bytes(self.send, enc, 0, total)
    let tag_fa : FixedArray[Byte] = FixedArray::make(16, b'\x00')
    for i = 0; i < 16; i = i + 1 {
      tag_fa[i] = tag[i]
    }
    buf_bytes(self.send, tag_fa, 0, 16)
  }
  self.seq_send += 1
}

///|
fn SshSession::send_bytes_raw(self : SshSession, data : FixedArray[Byte], off : Int, len : Int) -> Unit {
  buf_bytes(self.send, data, off, len)
}

///|
fn msg_new() -> @buffer.Buffer {
  @buffer.new()
}

///|
/// 组装 Buffer 里的消息并加密发送（to_bytes + 复制到 FixedArray + send_packet）
fn SshSession::send_buf_msg(self : SshSession, buf : @buffer.Buffer) -> Unit {
  let p = buf.to_bytes()
  let fa : FixedArray[Byte] = FixedArray::make(p.length(), b'\x00')
  for i = 0; i < p.length(); i = i + 1 {
    fa[i] = p[i]
  }
  self.send_packet(fa, p.length())
}

///|
/// 公钥 blob 写成 string：string("ssh-ed25519") + string(len 字节原始公钥)，
/// 整体再套一个 string 长度前缀（USERAUTH_REQUEST 的第 7 个字段）
fn buf_pubkey_blob(buf : @buffer.Buffer, pubkey : FixedArray[Byte], len : Int) -> Unit {
  let blob = msg_new()
  buf_string(blob, "ssh-ed25519")
  buf_u32(blob, len)
  for i = 0; i < len; i = i + 1 {
    buf_byte(blob, pubkey[i].to_int())
  }
  let p = blob.to_bytes()
  buf_u32(buf, p.length())
  for i = 0; i < p.length(); i = i + 1 {
    buf_byte(buf, p[i].to_int())
  }
}

///|
fn SshSession::send_message(self : SshSession, payload : FixedArray[Byte], len : Int) -> Unit {
  self.send_packet(payload, len)
}

///|
/// 我方版本 + KEXINIT（连接建立后立即发送）
fn SshSession::send_banner_and_kexinit(self : SshSession) -> Unit {
  if self.banner_sent {
    return
  }
  self.banner_sent = true
  let banner = @utf8.encode(SSH_VERSION + "\r\n")
  let banner_fa : FixedArray[Byte] = FixedArray::make(banner.length(), b'\x00')
  for i = 0; i < banner.length(); i = i + 1 {
    banner_fa[i] = banner[i]
  }
  self.send_bytes_raw(banner_fa, 0, banner.length())
  // KEXINIT 负载（同时留底用于交换哈希）
  let buf = msg_new()
  buf_byte(buf, MSG_KEXINIT)
  let cookie : FixedArray[Byte] = FixedArray::make(16, b'\x00')
  let _ = host_random(cookie, 16)
  buf_bytes(buf, cookie, 0, 16)
  buf_string(buf, "curve25519-sha256,curve25519-sha256@libssh.org")
  buf_string(buf, "ssh-ed25519,ecdsa-sha2-nistp256,rsa-sha2-512,rsa-sha2-256,ssh-rsa")
  buf_string(buf, "chacha20-poly1305@openssh.com")
  buf_string(buf, "chacha20-poly1305@openssh.com")
  buf_string(buf, "none")
  buf_string(buf, "none")
  buf_string(buf, "none")
  buf_string(buf, "none")
  buf_string(buf, "")
  buf_string(buf, "")
  buf_byte(buf, 0) // first_kex_packet_follows
  buf_u32(buf, 0) // reserved
  let payload = buf.to_bytes()
  let fa : FixedArray[Byte] = FixedArray::make(payload.length(), b'\x00')
  for i = 0; i < payload.length(); i = i + 1 {
    fa[i] = payload[i]
  }
  for i = 0; i < payload.length(); i = i + 1 {
    self.kexinit_local[i] = payload[i]
  }
  self.kexinit_local_len = payload.length()
  self.send_packet(fa, payload.length())
  self.phase = ST_HANDSHAKE
}

// ---------------- 接收解析

///|
fn SshSession::recv_compact(self : SshSession) -> Unit {
  // 简化：不做 head 移动，recv_len 紧凑
  let _ = self
}

///|
/// 读一行以 \r\n 结尾的版本串；成功则推进并保存
fn SshSession::try_read_version(self : SshSession) -> Bool {
  // 在 recv[0..recv_len) 找 "\r\n"
  let mut i = 0
  let mut found = -1
  while i + 1 < self.recv_len {
    if self.recv[i] == b'\r' && self.recv[i + 1] == b'\n' {
      found = i
      break
    }
    i += 1
  }
  if found < 0 {
    return false
  }
  // 该行应以 "SSH-" 开头；前面可能有其他 banner 行，跳过非 SSH 行
  let mut start = 0
  let mut ok = false
  // 只支持一行：若首行不是 SSH- 报错
  if found > 3 && self.recv[0] == b'S' && self.recv[1] == b'S' && self.recv[2] == b'H' &&
     self.recv[3] == b'-' {
    ok = true
    start = 0
  }
  if !ok {
    if self.recv[0] == b'S' && self.recv[1] == b'S' && self.recv[2] == b'H' && self.recv[3] == b'-' {
      ok = true
    }
  }
  if !ok {
    self.sess_fail("服务器版本行非法")
    return true
  }
  let n = found - start
  if n > 255 {
    self.sess_fail("服务器版本行过长")
    return true
  }
  for i = 0; i < n; i = i + 1 {
    self.server_version[i] = self.recv[i]
  }
  self.server_version_len = n
  self.version_done = true
  // 消费 recv 前 found+2 字节
  for i = 0; i < self.recv_len - found - 2; i = i + 1 {
    self.recv[i] = self.recv[found + 2 + i]
  }
  self.recv_len = self.recv_len - found - 2
  true
}

///|
/// 从队列取一个包；返回 0=数据不足，1=已处理，负=错误（已 sess_fail）
fn SshSession::recv_packet(self : SshSession) -> Int {
  if self.recv_len < 4 {
    return 0
  }
  if !self.enc_recv {
    let length = (self.recv[0].to_int() << 24) | (self.recv[1].to_int() << 16) |
      (self.recv[2].to_int() << 8) | self.recv[3].to_int()
    if length < 8 || length > MAX_PACKET {
      self.sess_fail("包长度非法：" + length.to_string())
      return -1
    }
    if self.recv_len < 4 + length {
      return 0
    }
    let padlen = self.recv[4].to_int()
    if padlen < 4 || padlen > length - 1 {
      self.sess_fail("填充长度非法")
      return -1
    }
    let payload_len = length - 1 - padlen
    let payload : FixedArray[Byte] = FixedArray::make(payload_len, b'\x00')
    for i = 0; i < payload_len; i = i + 1 {
      payload[i] = self.recv[5 + i]
    }
    self.consume(4 + length)
    self.seq_recv += 1
    self.dispatch(payload, payload_len)
    return 1
  }
  // 加密包：先解密 4 字节长度
  let nonce : FixedArray[Byte] = FixedArray::make(12, b'\x00')
  nonce_for(self.seq_recv, nonce)
  let raw4 : FixedArray[Byte] = FixedArray::make(4, b'\x00')
  for i = 0; i < 4; i = i + 1 {
    raw4[i] = self.recv[i]
  }
  let lenfield : FixedArray[Byte] = FixedArray::make(4, b'\x00')
  chacha20_xor(self.dec_head, 0, nonce, raw4, 0, 4, lenfield, 0)
  let length = (lenfield[0].to_int() << 24) | (lenfield[1].to_int() << 16) |
    (lenfield[2].to_int() << 8) | lenfield[3].to_int()
  if length < 8 || length > MAX_PACKET {
    self.sess_fail("加密包长度非法：" + length.to_string())
    return -1
  }
  if self.recv_len < 4 + length + 16 {
    return 0
  }
  let encbody : FixedArray[Byte] = FixedArray::make(length, b'\x00')
  for i = 0; i < length; i = i + 1 {
    encbody[i] = self.recv[4 + i]
  }
  let tag : FixedArray[Byte] = FixedArray::make(16, b'\x00')
  for i = 0; i < 16; i = i + 1 {
    tag[i] = self.recv[4 + length + i]
  }
  // poly 校验（tag 先验证再解密）
  let poly_key : FixedArray[Byte] = FixedArray::make(32, b'\x00')
  let zeros : FixedArray[Byte] = FixedArray::make(32, b'\x00')
  chacha20_xor(self.dec_main, 0, nonce, zeros, 0, 32, poly_key, 0)
  let aad : FixedArray[Byte] = FixedArray::make(4 + length, b'\x00')
  for i = 0; i < 4; i = i + 1 {
    aad[i] = raw4[i]
  }
  for i = 0; i < length; i = i + 1 {
    aad[4 + i] = encbody[i]
  }
  let expect = poly1305(poly_key, aad, 0, 4 + length)
  let mut mismatch = false
  for i = 0; i < 16; i = i + 1 {
    if expect[i] != tag[i] {
      mismatch = true
    }
  }
  if mismatch {
    self.sess_fail("MAC 验证失败（会话可能被篡改或密钥派生出错）")
    return -1
  }
  let body : FixedArray[Byte] = FixedArray::make(length, b'\x00')
  chacha20_xor(self.dec_main, 1, nonce, encbody, 0, length, body, 0)
  let padlen = body[0].to_int()
  if padlen < 4 || padlen > length - 1 {
    self.sess_fail("加密包填充长度非法")
    return -1
  }
  let payload_len = length - 1 - padlen
  let payload : FixedArray[Byte] = FixedArray::make(payload_len, b'\x00')
  for i = 0; i < payload_len; i = i + 1 {
    payload[i] = body[1 + i]
  }
  self.consume(4 + length + 16)
  self.seq_recv += 1
  self.dispatch(payload, payload_len)
  return 1
}

///|
fn SshSession::consume(self : SshSession, n : Int) -> Unit {
  for i = 0; i < self.recv_len - n; i = i + 1 {
    self.recv[i] = self.recv[n + i]
  }
  self.recv_len -= n
}

// ---------------- 消息处理

///|
fn SshSession::dispatch(self : SshSession, payload : FixedArray[Byte], len : Int) -> Unit {
  if len < 1 {
    return
  }
  let msg = payload[0].to_int()
  match msg {
    m if m == MSG_DISCONNECT => {
      // u32 code, string desc, string lang
      let reader = SshIn::new(payload, len)
      let _ = reader.in_byte()
      let _ = reader.in_u32()
      let desc = reader.in_string()
      let mut text = "服务器断开连接"
      match desc {
        Some(d) => {
          let s = @utf8.decode_lossy(fa_to_bytes(d))
          if s.length() > 0 {
            text = "服务器断开：" + s
          }
        }
        None => ()
      }
      self.sess_fail(text)
    }
    m if m == MSG_KEXINIT => {
      // 保存远端 kexinit 负载（交换哈希用），再协商并发 ECDH_INIT
      for i = 0; i < len && i < self.kexinit_remote.length(); i = i + 1 {
        self.kexinit_remote[i] = payload[i]
      }
      self.kexinit_remote_len = if len < self.kexinit_remote.length() {
        len
      } else {
        self.kexinit_remote.length()
      }
      // 解析各名单（cookie 16 字节后 10 个 string）
      let reader = SshIn::new(payload, len)
      let _ = reader.in_byte()
      let _ = reader.in_take(16)
      let lists : Array[String?] = []
      for _i = 0; _i < 10; _i = _i + 1 {
        let s = reader.in_string()
        match s {
          Some(b) => lists.push(Some(@utf8.decode_lossy(fa_to_bytes(b))))
          None => lists.push(None)
        }
      }
      // 协商
      let kex_ok = match lists[0] {
        Some(v) => name_list_pick(v, ["curve25519-sha256", "curve25519-sha256@libssh.org"]) != ""
        None => false
      }
      if !kex_ok {
        self.sess_fail("服务器不支持 curve25519-sha256 密钥交换")
        return
      }
      let cipher_ok = (match lists[2] {
        Some(v) => name_list_pick(v, ["chacha20-poly1305@openssh.com"]) != ""
        None => false
      }) &&
      (match lists[3] {
        Some(v) => name_list_pick(v, ["chacha20-poly1305@openssh.com"]) != ""
        None => false
      })
      if !cipher_ok {
        self.sess_fail("服务器不支持 chacha20-poly1305@openssh.com 加密")
        return
      }
      // 生成 x25519 临时密钥对
      let priv_ : FixedArray[Byte] = FixedArray::make(32, b'\x00')
      let _ = host_random(priv_, 32)
      priv_[0] = priv_[0] & (0xf8).to_byte()
      priv_[31] = priv_[31] & (0x7f).to_byte()
      priv_[31] = priv_[31] | (0x40).to_byte()
      for i = 0; i < 32; i = i + 1 {
        self.privkey[i] = priv_[i]
      }
      x25519_base(self.pubkey, 0, priv_, 0)
      // 发 KEX_ECDH_INIT：byte 30 + string e
      let buf = msg_new()
      buf_byte(buf, MSG_KEX_ECDH_INIT)
      buf_string_raw(buf, self.pubkey, 0, 32)
      let p = buf.to_bytes()
      let fa : FixedArray[Byte] = FixedArray::make(p.length(), b'\x00')
      for i = 0; i < p.length(); i = i + 1 {
        fa[i] = p[i]
      }
      self.send_packet(fa, p.length())
    }
    m if m == MSG_KEX_ECDH_REPLY => {
      // string K_S, string f, string s（签名，不校验）
      let reader = SshIn::new(payload, len)
      let _ = reader.in_byte()
      let ks = reader.in_string()
      let f = reader.in_string()
      let _sig = reader.in_string()
      match (ks, f) {
        (Some(ks_v), Some(f_v)) => {
          if f_v.length() != 32 {
            self.sess_fail("服务器 ECDH 公钥长度非法")
            return
          }
          // 共享秘密
          let shared : FixedArray[Byte] = FixedArray::make(32, b'\x00')
          x25519(shared, 0, self.privkey, 0, f_v, 0)
          for i = 0; i < 32; i = i + 1 {
            self.dbg_f[i] = f_v[i]
            self.dbg_shared[i] = shared[i]
          }
          let ks_len = if ks_v.length() < 512 { ks_v.length() } else { 512 }
          for i = 0; i < ks_len; i = i + 1 {
            self.dbg_ks[i] = ks_v[i]
          }
          // 交换哈希：H = sha256(V_C || V_S || I_C || I_S || K_S || e || f || K)
          let hbuf = msg_new()
          buf_string(hbuf, SSH_VERSION)
          // V_S：去 CRLF 的服务器版本
          let vs : FixedArray[Byte] = FixedArray::make(self.server_version_len, b'\x00')
          for i = 0; i < self.server_version_len; i = i + 1 {
            vs[i] = self.server_version[i]
          }
          buf_string_raw(hbuf, vs, 0, self.server_version_len)
          buf_string_raw(hbuf, self.kexinit_local, 0, self.kexinit_local_len)
          buf_string_raw(hbuf, self.kexinit_remote, 0, self.kexinit_remote_len)
          buf_string_raw(hbuf, ks_v, 0, ks_v.length())
          buf_string_raw(hbuf, self.pubkey, 0, 32)
          buf_string_raw(hbuf, f_v, 0, 32)
          // K 以 mpint 编码
          buf_mpint(hbuf, shared, 0, 32)
          let hbytes = hbuf.to_bytes()
          let h = sha256(hbytes, 0, hbytes.length())
          // session_id = 首次交换哈希
          for i = 0; i < 32; i = i + 1 {
            self.session_id[i] = h[i]
            self.dbg_hash[i] = h[i]
          }
          // 派生密钥：HASH(K || H || "A"||..., 64 字节 c2s)；"B" → s2c
          let kfa : FixedArray[Byte] = FixedArray::make(32, b'\x00')
          for i = 0; i < 32; i = i + 1 {
            kfa[i] = shared[i]
          }
          // RFC 4253 7.2：'A'/'B' 是 IV，'C'/'D' 是加密密钥
          // chacha20-poly1305 的 64 字节密钥 = 'C'（c2s）/ 'D'（s2c）
          let key_c2s = derive_key(kfa, h, self.session_id, 67) // 'C'
          let key_s2c = derive_key(kfa, h, self.session_id, 68) // 'D'
          for i = 0; i < 32; i = i + 1 {
            self.enc_main[i] = key_c2s[i]
            self.enc_head[i] = key_c2s[32 + i]
            self.dec_main[i] = key_s2c[i]
            self.dec_head[i] = key_s2c[32 + i]
          }
          // 发 NEWKEYS（最后一个明文包）
          let nk : FixedArray[Byte] = FixedArray::make(1, MSG_NEWKEYS.to_byte())
          self.send_packet(nk, 1)
          self.enc_send = true
          // 注意：NEWKEYS 之后序列号不重置（继续计数）
          // 加密发 SERVICE_REQUEST
          let buf = msg_new()
          buf_byte(buf, MSG_SERVICE_REQUEST)
          buf_string(buf, "ssh-userauth")
          let p = buf.to_bytes()
          let fa : FixedArray[Byte] = FixedArray::make(p.length(), b'\x00')
          for i = 0; i < p.length(); i = i + 1 {
            fa[i] = p[i]
          }
          self.send_packet(fa, p.length())
        }
        _ => self.sess_fail("KEX_ECDH_REPLY 解析失败")
      }
    }
    m if m == MSG_NEWKEYS => {
      // 序列号不重置；收发继续计数
      self.enc_recv = true
    }
    m if m == MSG_SERVICE_ACCEPT => {
      // 先发 USERAUTH_REQUEST（none）：codespace sshd 信任隧道连接，无需密码；
      // 若失败且服务器允许 password 再回退（在 USERAUTH_FAILURE 分支处理）
      let buf = msg_new()
      buf_byte(buf, MSG_USERAUTH_REQUEST)
      buf_string(buf, self.user)
      buf_string(buf, "ssh-connection")
      buf_string(buf, "none")
      let p = buf.to_bytes()
      let fa : FixedArray[Byte] = FixedArray::make(p.length(), b'\x00')
      for i = 0; i < p.length(); i = i + 1 {
        fa[i] = p[i]
      }
      self.send_packet(fa, p.length())
    }
    m if m == MSG_USERAUTH_FAILURE => {
      // 载荷：byte 51 + string name-list（可继续的方法）+ bool partial_success
      let reader = SshIn::new(payload, len)
      let _ = reader.in_byte()
      let methods = reader.in_string()
      let methods_str = match methods {
        Some(bs) => @utf8.decode_lossy(fa_to_bytes(bs))
        None => ""
      }
      if methods_str.contains("password") && self.password.length() > 0 && not(self.auth_pw_sent) {
        self.auth_pw_sent = true
        let buf = msg_new()
        buf_byte(buf, MSG_USERAUTH_REQUEST)
        buf_string(buf, self.user)
        buf_string(buf, "ssh-connection")
        buf_string(buf, "password")
        buf_byte(buf, 0)
        buf_string(buf, self.password)
        self.send_buf_msg(buf)
      } else if methods_str.contains("publickey") && self.auth_pubkey_len > 0 && not(self.auth_pk_sent) {
        // 构造待签名数据（RFC 4252 7）：
        //   string session_id + USERAUTH_REQUEST（publickey、has_sig=true、不含最终签名字段）
        self.auth_pk_sent = true
        let buf = msg_new()
        buf_u32(buf, self.session_id.length())
        for i = 0; i < self.session_id.length(); i = i + 1 {
          buf_byte(buf, self.session_id[i].to_int())
        }
        buf_byte(buf, MSG_USERAUTH_REQUEST)
        buf_string(buf, self.user)
        buf_string(buf, "ssh-connection")
        buf_string(buf, "publickey")
        buf_byte(buf, 1)
        buf_string(buf, "ssh-ed25519")
        // 公钥 blob = string("ssh-ed25519") + string(32 字节原始公钥)
        buf_pubkey_blob(buf, self.auth_pubkey, self.auth_pubkey_len)
        self.sigdata = buf.to_bytes()
        self.phase = ST_SIGWAIT
      } else {
        self.sess_fail("认证失败：服务器拒绝用户名/密码（可用方法：" + methods_str + "）")
      }
    }
    m if m == MSG_USERAUTH_SUCCESS => {
      // 开会话通道
      let buf = msg_new()
      buf_byte(buf, MSG_CHANNEL_OPEN)
      buf_string(buf, "session")
      buf_u32(buf, 0) // 本地通道号
      buf_u32(buf, 2097152) // 窗口
      buf_u32(buf, 32768) // 最大包
      let p = buf.to_bytes()
      let fa : FixedArray[Byte] = FixedArray::make(p.length(), b'\x00')
      for i = 0; i < p.length(); i = i + 1 {
        fa[i] = p[i]
      }
      self.send_packet(fa, p.length())
    }
    m if m == MSG_CHANNEL_OPEN_CONFIRMATION => {
      let reader = SshIn::new(payload, len)
      let _ = reader.in_byte()
      let _local = reader.in_u32()
      let remote = reader.in_u32()
      let win = reader.in_u32()
      let _max = reader.in_u32()
      self.remote_chan = remote
      self.remote_window = win
      self.phase = ST_READY
      // 发 exec / shell 请求
      let buf = msg_new()
      buf_byte(buf, MSG_CHANNEL_REQUEST)
      buf_u32(buf, self.remote_chan)
      if self.command.length() > 0 {
        buf_string(buf, "exec")
        buf_byte(buf, 1)
        buf_string(buf, self.command)
      } else {
        buf_string(buf, "shell")
        buf_byte(buf, 1)
      }
      let p = buf.to_bytes()
      let fa : FixedArray[Byte] = FixedArray::make(p.length(), b'\x00')
      for i = 0; i < p.length(); i = i + 1 {
        fa[i] = p[i]
      }
      self.send_packet(fa, p.length())
    }
    m if m == MSG_CHANNEL_OPEN_FAILURE => {
      self.sess_fail("打开会话通道被拒")
    }
    m if m == MSG_CHANNEL_WINDOW_ADJUST => {
      let reader = SshIn::new(payload, len)
      let _ = reader.in_byte()
      let _ch = reader.in_u32()
      let n = reader.in_u32()
      if n > 0 {
        self.remote_window += n
      }
    }
    m if m == MSG_CHANNEL_DATA => {
      let reader = SshIn::new(payload, len)
      let _ = reader.in_byte()
      let _ch = reader.in_u32()
      match reader.in_string() {
        Some(d) => {
          if self.data_len + d.length() > DATA_CAP {
            self.sess_fail("通道数据缓冲溢出")
            return
          }
          for i = 0; i < d.length(); i = i + 1 {
            self.data_buf[self.data_len + i] = d[i]
          }
          self.data_len += d.length()
        }
        None => ()
      }
    }
    m if m == MSG_CHANNEL_EXTENDED_DATA => {
      // stderr：并入 stdout（工作台终端一并显示）
      let reader = SshIn::new(payload, len)
      let _ = reader.in_byte()
      let _ch = reader.in_u32()
      let _ = reader.in_u32()
      match reader.in_string() {
        Some(d) => {
          if self.data_len + d.length() > DATA_CAP {
            self.sess_fail("通道数据缓冲溢出")
            return
          }
          for i = 0; i < d.length(); i = i + 1 {
            self.data_buf[self.data_len + i] = d[i]
          }
          self.data_len += d.length()
        }
        None => ()
      }
    }
    m if m == MSG_CHANNEL_EOF => {
      self.chan_eof = true
      if self.have_exit {
        self.phase = ST_FINISHED
      }
    }
    m if m == MSG_CHANNEL_CLOSE => {
      // 回敬 CHANNEL_CLOSE
      let buf = msg_new()
      buf_byte(buf, MSG_CHANNEL_CLOSE)
      buf_u32(buf, self.remote_chan)
      let p = buf.to_bytes()
      let fa : FixedArray[Byte] = FixedArray::make(p.length(), b'\x00')
      for i = 0; i < p.length(); i = i + 1 {
        fa[i] = p[i]
      }
      self.send_packet(fa, p.length())
      self.phase = if self.have_exit { ST_FINISHED } else { ST_CLOSED }
    }
    m if m == MSG_CHANNEL_REQUEST => {
      let reader = SshIn::new(payload, len)
      let _ = reader.in_byte()
      let _ch = reader.in_u32()
      match reader.in_string() {
        Some(t) => {
          let typ = @utf8.decode_lossy(fa_to_bytes(t))
          // want_reply：1 字节 boolean（type 专属数据之前）
          let _want_reply = reader.in_byte()
          if typ == "exit-status" {
            let code = reader.in_u32()
            self.exit_code = if code >= 0 { code } else { 0 }
            self.have_exit = true
            if self.chan_eof {
              self.phase = ST_FINISHED
            }
          } else if typ == "exit-signal" {
            self.exit_code = 130
            self.have_exit = true
            if self.chan_eof {
              self.phase = ST_FINISHED
            }
          }
        }
        None => ()
      }
    }
    _ => () // 忽略：GLOBAL_REQUEST / DEBUG / IGNORE / BANNER 等
  }
}

///|
/// 密钥派生：RFC 4253 §7.2
///   K1 = HASH(K || H || X || session_id)，X = 'A'/'B' …
///   需要更长时 Ki+1 = HASH(K || H || K1..Ki)
fn derive_key(k : FixedArray[Byte], h : Bytes, session_id : FixedArray[Byte], tag : Int) -> FixedArray[Byte] {
  // 目标 64 字节（chacha20-poly1305 双密钥）
  // K 必须按 mpint 编码（RFC 4253 第 7.2 节）
  let kbuf = @buffer.new()
  buf_mpint(kbuf, k, 0, k.length())
  let kbytes = kbuf.to_bytes()
  let km : FixedArray[Byte] = FixedArray::make(kbytes.length(), b'\x00')
  for i = 0; i < kbytes.length(); i = i + 1 {
    km[i] = kbytes[i]
  }
  let parts : Array[Bytes] = []
  // K || H || X || session_id
  let first = @buffer.new()
  buf_bytes(first, km, 0, km.length())
  buf_bytes(first, bytes_to_fa(h, 0, 32, 0), 0, 32)
  buf_byte(first, tag)
  buf_bytes(first, session_id, 0, 32)
  let h1 = sha256(first.to_bytes(), 0, first.to_bytes().length())
  parts.push(h1)
  // K || H || K1
  let second = @buffer.new()
  buf_bytes(second, km, 0, km.length())
  buf_bytes(second, bytes_to_fa(h, 0, 32, 0), 0, 32)
  buf_bytes(second, bytes_to_fa(h1, 0, 32, 0), 0, 32)
  let h2 = sha256(second.to_bytes(), 0, second.to_bytes().length())
  parts.push(h2)
  let out : FixedArray[Byte] = FixedArray::make(64, b'\x00')
  for i = 0; i < 32; i = i + 1 {
    out[i] = h1[i]
    out[32 + i] = h2[i]
  }
  out
}

// ---------------- 会话表与导出 API

///|
struct Sessions {
  slots : Array[SshSession?]
}

///|
let g_sessions : Sessions = { slots: [
    None, None, None, None, None, None, None, None,
  ] }

///|
fn sess_of(handle : Int) -> SshSession? {
  if handle <= 0 || handle > 8 {
    return None
  }
  g_sessions.slots[handle - 1]
}

///|
#export_name("alloc")
pub fn alloc(n : Int) -> Bytes {
  Bytes::make(n, b'\x00')
}

///|
#export_name("ssh_new")
pub fn ssh_new() -> Int {
  let _ = g_sessions.slots.length() // 占位
  for i = 0; i < 8; i = i + 1 {
    match g_sessions.slots[i] {
      None => {
        g_sessions.slots[i] = Some(new_session())
        return i + 1
      }
      Some(_) => ()
    }
  }
  0
}

///|
#export_name("ssh_free")
pub fn ssh_free(handle : Int) -> Unit {
  if handle > 0 && handle <= 8 {
    g_sessions.slots[handle - 1] = None
  }
}

///|
fn set_string_field(handle : Int, field : Int, data : Bytes, len : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      let str = @utf8.decode_lossy(data[:len])
      if field == 0 {
        s.user = str
      } else if field == 1 {
        s.password = str
      } else if field == 2 {
        s.command = str
      }
      0
    }
    None => -1
  }
}

///|
#export_name("ssh_set_user")
pub fn ssh_set_user(handle : Int, data : Bytes, len : Int) -> Int {
  set_string_field(handle, 0, data, len)
}

///|
#export_name("ssh_set_password")
pub fn ssh_set_password(handle : Int, data : Bytes, len : Int) -> Int {
  set_string_field(handle, 1, data, len)
}

///|
#export_name("ssh_set_command")
pub fn ssh_set_command(handle : Int, data : Bytes, len : Int) -> Int {
  set_string_field(handle, 2, data, len)
}

///|
/// 设置 publickey 认证用的 ed25519 公钥（32 字节原始公钥）
#export_name("ssh_set_auth_pubkey")
pub fn ssh_set_auth_pubkey(handle : Int, data : Bytes, len : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      if len <= 0 || len > 64 {
        return -1
      }
      for i = 0; i < len; i = i + 1 {
        s.auth_pubkey[i] = data[i]
      }
      s.auth_pubkey_len = len
      0
    }
    None => -1
  }
}

///|
/// 取出待签名数据（ST_SIGWAIT 时 JS 用私钥对其签名）
#export_name("ssh_sig_request")
pub fn ssh_sig_request(handle : Int, out : FixedArray[Byte], cap : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      let n = if s.sigdata.length() < cap { s.sigdata.length() } else { cap }
      for i = 0; i < n; i = i + 1 {
        out[i] = s.sigdata[i]
      }
      n
    }
    None => -1
  }
}

///|
/// JS 回传签名后，组装并发送 publickey 的 USERAUTH_REQUEST
#export_name("ssh_set_signature")
pub fn ssh_set_signature(handle : Int, data : Bytes, len : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      if s.phase != ST_SIGWAIT || len <= 0 {
        return -1
      }
      s.sig = data[:len].to_bytes()
      s.phase = ST_HANDSHAKE
      let buf = msg_new()
      buf_byte(buf, MSG_USERAUTH_REQUEST)
      buf_string(buf, s.user)
      buf_string(buf, "ssh-connection")
      buf_string(buf, "publickey")
      buf_byte(buf, 1)
      buf_string(buf, "ssh-ed25519")
      // 公钥 blob = string("ssh-ed25519") + string(32 字节原始公钥)
      buf_pubkey_blob(buf, s.auth_pubkey, s.auth_pubkey_len)
      // 签名字段 = string( string("ssh-ed25519") + string(签名字节) )
      let sigblob = msg_new()
      buf_string(sigblob, "ssh-ed25519")
      let siglen = s.sig.length()
      buf_u32(sigblob, siglen)
      for i = 0; i < siglen; i = i + 1 {
        buf_byte(sigblob, s.sig[i].to_int())
      }
      let sp = sigblob.to_bytes()
      buf_u32(buf, sp.length())
      for i = 0; i < sp.length(); i = i + 1 {
        buf_byte(buf, sp[i].to_int())
      }
      s.send_buf_msg(buf)
      0
    }
    None => -1
  }
}

///|
#export_name("ssh_connect")
pub fn ssh_connect(handle : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      s.send_banner_and_kexinit()
      if s.phase == ST_ERROR {
        -1
      } else {
        0
      }
    }
    None => -1
  }
}

///|
#export_name("ssh_feed")
pub fn ssh_feed(handle : Int, data : Bytes, len : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      if s.phase == ST_ERROR {
        return -1
      }
      if s.recv_len + len > RECV_CAP {
        s.sess_fail("接收缓冲溢出")
        return -1
      }
      for i = 0; i < len; i = i + 1 {
        s.recv[s.recv_len + i] = data[i]
      }
      s.recv_len += len
      // 先解析版本行
      if !s.version_done {
        let done = s.try_read_version()
        if !done {
          return s.phase
        }
        if s.phase == ST_ERROR {
          return -1
        }
      }
      // 循环取包
      let mut again = true
      while again {
        let r = s.recv_packet()
        if r < 0 {
          return -1
        }
        if r == 0 {
          again = false
        }
      }
      s.phase
    }
    None => -2 // 句柄非法
  }
}

///|
#export_name("ssh_out")
pub fn ssh_out(handle : Int, out : FixedArray[Byte], cap : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      let bytes = s.send.to_bytes()
      let n = if bytes.length() < cap { bytes.length() } else { cap }
      for i = 0; i < n; i = i + 1 {
        out[i] = bytes[i]
      }
      if n > 0 {
        // 从队列移除已取走部分
        let rest : FixedArray[Byte] = FixedArray::make(bytes.length() - n, b'\x00')
        for i = 0; i < bytes.length() - n; i = i + 1 {
          rest[i] = bytes[n + i]
        }
        s.send.reset()
        buf_bytes(s.send, rest, 0, bytes.length() - n)
      }
      n
    }
    None => -1
  }
}

///|
#export_name("ssh_data")
pub fn ssh_data(handle : Int, out : FixedArray[Byte], cap : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      let n = if s.data_len < cap { s.data_len } else { cap }
      for i = 0; i < n; i = i + 1 {
        out[i] = s.data_buf[i]
      }
      if n > 0 {
        for i = 0; i < s.data_len - n; i = i + 1 {
          s.data_buf[i] = s.data_buf[n + i]
        }
        s.data_len -= n
      }
      n
    }
    None => -1
  }
}

///|
#export_name("ssh_write")
pub fn ssh_write(handle : Int, data : Bytes, len : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      if s.remote_chan < 0 {
        return -1
      }
      let buf = msg_new()
      buf_byte(buf, MSG_CHANNEL_DATA)
      buf_u32(buf, s.remote_chan)
      buf_string_raw(buf, bytes_to_fa(data, 0, len, 0), 0, len)
      let p = buf.to_bytes()
      let fa : FixedArray[Byte] = FixedArray::make(p.length(), b'\x00')
      for i = 0; i < p.length(); i = i + 1 {
        fa[i] = p[i]
      }
      s.send_packet(fa, p.length())
      0
    }
    None => -1
  }
}

///|
#export_name("ssh_status")
pub fn ssh_status(handle : Int) -> Int {
  match sess_of(handle) {
    Some(s) => s.phase
    None => -1
  }
}

///|
#export_name("ssh_exit")
pub fn ssh_exit(handle : Int) -> Int {
  match sess_of(handle) {
    Some(s) => s.exit_code
    None => -1
  }
}

///|
///|
/// 调试用：导出密码学材料（u16 长度前缀的 TLV）
///   1=privkey 2=pubkey 3=f 4=K_S 5=shared 6=H 7=session_id
///   8=enc_main 9=enc_head 10=dec_main 11=dec_head 12=kexinit_local 13=kexinit_remote
#export_name("ssh_debug")
pub fn ssh_debug(handle : Int, out : FixedArray[Byte], cap : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      let buf = @buffer.new()
      let items : Array[(Int, FixedArray[Byte], Int)] = [
        (1, s.privkey, 32),
        (2, s.pubkey, 32),
        (3, s.dbg_f, 32),
        (4, s.dbg_ks, 512),
        (5, s.dbg_shared, 32),
        (6, s.dbg_hash, 32),
        (7, s.session_id, 32),
        (8, s.enc_main, 32),
        (9, s.enc_head, 32),
        (10, s.dec_main, 32),
        (11, s.dec_head, 32),
        (12, s.kexinit_local, s.kexinit_local_len),
        (13, s.kexinit_remote, s.kexinit_remote_len),
        (14, s.dbg_encused, 32),
        (15, s.dbg_polykey, 32),
        (16, s.dbg_last_nonce, 12),
      ]
      // 20=seq_send 用于最后一个加密包 21=total
      buf_byte(buf, 20)
      buf_byte(buf, 0)
      buf_byte(buf, 1)
      buf_byte(buf, s.dbg_last_seq)
      buf_byte(buf, 21)
      buf_byte(buf, 0)
      buf_byte(buf, 1)
      buf_byte(buf, s.dbg_last_total)
      for i = 0; i < items.length(); i = i + 1 {
        let tag = items[i].0
        let data = items[i].1
        let n = items[i].2
        buf_byte(buf, tag)
        buf_byte(buf, (n >> 8) & 0xff)
        buf_byte(buf, n & 0xff)
        buf_bytes(buf, data, 0, n)
      }
      let bytes = buf.to_bytes()
      let n = if bytes.length() < cap { bytes.length() } else { cap }
      for i = 0; i < n; i = i + 1 {
        out[i] = bytes[i]
      }
      n
    }
    None => -1
  }
}

#export_name("ssh_message")
pub fn ssh_message(handle : Int, out : FixedArray[Byte], cap : Int) -> Int {
  match sess_of(handle) {
    Some(s) => {
      if s.error.length() == 0 {
        return 0
      }
      let bytes = @utf8.encode(s.error)
      let n = if bytes.length() < cap { bytes.length() } else { cap }
      for i = 0; i < n; i = i + 1 {
        out[i] = bytes[i]
      }
      n
    }
    None => -1
  }
}
