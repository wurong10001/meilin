// meilin 工作台 vendor 入口：打包 isomorphic-git + LightningFS 为浏览器全局
import { Buffer } from 'buffer'
import * as git from 'isomorphic-git'
import * as http from 'isomorphic-git/http/web'
import LightningFS from '@isomorphic-git/lightning-fs'

if (typeof window !== 'undefined') {
  if (!window.Buffer) window.Buffer = Buffer
  window.isomorphicGit = git
  window.isomorphicGitHttp = http
  window.LightningFS = LightningFS
}
