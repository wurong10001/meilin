/*
 * ssh_transport.c —— MoonBit sshlib 的 native C 传输层
 *
 * 架构：MoonBit 侧提供 libssh 风格的 API，真正的传输委托给系统
 * ssh 客户端：spawn 子进程，用管道连接其 stdin/stdout。
 *
 * 跨边界数据用「NUL 分隔的参数串」或裸字节缓冲区传递，避免直接处理
 * MoonBit 的 UTF-16 字符串布局。
 *
 * 导出符号（sshlib/ssh.mbt 用 extern "C" 绑定）：
 *   meilin_ssh_spawn(blob)             spawn ssh（管道连接 stdin/stdout），返回句柄，0=失败
 *   meilin_ssh_system(blob)            spawn ssh（继承 stdio，用于交互式会话），返回退出码
 *   meilin_ssh_read(handle, buf, len)  读子进程 stdout，返回字节数；-1=出错，0=EOF
 *   meilin_ssh_write(handle, buf, len) 写子进程 stdin，返回字节数；-1=出错
 *   meilin_ssh_write_eof(handle)       关闭 stdin 写端
 *   meilin_ssh_close(handle)           关闭并回收子进程，返回退出码
 *   meilin_ssh_alive(handle)           子进程是否仍在运行（1/0）
 *   meilin_ssh_error(buf)              拷贝最近一条错误文本到 buf，返回长度
 */

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <unistd.h>
#include <signal.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <moonbit.h>

#define MAX_SESSIONS 8

struct meilin_ssh_sess {
  pid_t pid;
  int in_fd;  /* 写到子进程 stdin */
  int out_fd; /* 读子进程 stdout */
};

static struct meilin_ssh_sess g_sess[MAX_SESSIONS];
static char g_error[512];

static void ssh_set_error(const char *msg) {
  if (!msg) msg = "unknown error";
  snprintf(g_error, sizeof(g_error), "%s", msg);
}

/* 把 NUL 分隔的参数串拆成 execvp 用的 argv。
 * *copy_out 持有底层 buffer（argv 各段指向其内部），调用方先 free(argv) 再 free(copy)。
 * 返回参数个数；<=0 表示出错。 */
static int ssh_parse_argv(moonbit_bytes_t blob, int32_t len, char ***argv_out, char **copy_out) {
  if (len <= 0 || blob == NULL) {
    ssh_set_error("空参数串");
    return -1;
  }
  char *copy = (char *)malloc((size_t)len + 1);
  if (!copy) {
    ssh_set_error("内存不足");
    return -1;
  }
  memcpy(copy, blob, (size_t)len);
  copy[len] = '\0';
  int cap = 8, argc = 0;
  char **argv = (char **)malloc((size_t)cap * sizeof(char *));
  if (!argv) {
    free(copy);
    ssh_set_error("内存不足");
    return -1;
  }
  int i = 0;
  while (i < len) {
    int j = i;
    while (j < len && copy[j] != '\0') j++;
    if (j > i) {
      if (argc >= cap) {
        cap *= 2;
        char **na = (char **)realloc(argv, (size_t)cap * sizeof(char *));
        if (!na) { free(argv); free(copy); ssh_set_error("内存不足"); return -1; }
        argv = na;
      }
      argv[argc++] = copy + i;
    }
    i = j + 1;
  }
  if (argc == 0) {
    free(argv);
    free(copy);
    ssh_set_error("空参数串");
    return -1;
  }
  argv[argc] = NULL;
  *argv_out = argv;
  *copy_out = copy;
  return argc;
}

static int ssh_alloc_slot(void) {
  for (int i = 0; i < MAX_SESSIONS; i++) {
    if (g_sess[i].pid == 0) return i;
  }
  ssh_set_error("同时打开的 ssh 会话太多");
  return -1;
}

MOONBIT_FFI_EXPORT
int32_t meilin_ssh_spawn(moonbit_bytes_t blob) {
  int32_t len = Moonbit_array_length(blob);
  char **argv = NULL, *copy = NULL;
  int argc = ssh_parse_argv(blob, len, &argv, &copy);
  if (argc <= 0) return 0;
  int slot = ssh_alloc_slot();
  if (slot < 0) { free(argv); free(copy); return 0; }

  int inpipe[2], outpipe[2];
  if (pipe(inpipe) != 0 || pipe(outpipe) != 0) {
    ssh_set_error("创建管道失败");
    free(argv); free(copy);
    return 0;
  }
  pid_t pid = fork();
  if (pid < 0) {
    ssh_set_error("fork 失败");
    close(inpipe[0]); close(inpipe[1]);
    close(outpipe[0]); close(outpipe[1]);
    free(argv); free(copy);
    return 0;
  }
  if (pid == 0) {
    /* 子进程：stdin 来自 inpipe，stdout 写到 outpipe，stderr 继承 */
    dup2(inpipe[0], STDIN_FILENO);
    dup2(outpipe[1], STDOUT_FILENO);
    close(inpipe[0]); close(inpipe[1]);
    close(outpipe[0]); close(outpipe[1]);
    signal(SIGPIPE, SIG_DFL);
    execvp(argv[0], argv);
    _exit(127);
  }
  close(inpipe[0]);
  close(outpipe[1]);
  g_sess[slot].pid = pid;
  g_sess[slot].in_fd = inpipe[1];
  g_sess[slot].out_fd = outpipe[0];
  free(argv);
  free(copy);
  return slot + 1;
}

static int ssh_check_handle(int32_t handle) {
  if (handle <= 0 || handle > MAX_SESSIONS) return -1;
  if (g_sess[handle - 1].pid == 0) return -1;
  return handle - 1;
}

MOONBIT_FFI_EXPORT
int32_t meilin_ssh_read(int32_t handle, moonbit_bytes_t buf, int32_t len) {
  int slot = ssh_check_handle(handle);
  if (slot < 0) { ssh_set_error("无效会话句柄"); return -1; }
  int32_t cap = Moonbit_array_length(buf);
  if (len > cap) len = cap;
  if (len <= 0) return 0;
  for (;;) {
    ssize_t n = read(g_sess[slot].out_fd, buf, (size_t)len);
    if (n < 0) {
      if (errno == EINTR) continue;
      ssh_set_error("读 ssh 输出失败");
      return -1;
    }
    return (int32_t)n;
  }
}

MOONBIT_FFI_EXPORT
int32_t meilin_ssh_write(int32_t handle, moonbit_bytes_t buf, int32_t len) {
  int slot = ssh_check_handle(handle);
  if (slot < 0) { ssh_set_error("无效会话句柄"); return -1; }
  int32_t cap = Moonbit_array_length(buf);
  if (len > cap) len = cap;
  size_t off = 0;
  while (off < (size_t)len) {
    ssize_t n = write(g_sess[slot].in_fd, (const uint8_t *)buf + off, (size_t)len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      ssh_set_error("写 ssh 输入失败");
      return -1;
    }
    off += (size_t)n;
  }
  return len;
}

MOONBIT_FFI_EXPORT
int32_t meilin_ssh_write_eof(int32_t handle) {
  int slot = ssh_check_handle(handle);
  if (slot < 0) { ssh_set_error("无效会话句柄"); return -1; }
  if (g_sess[slot].in_fd >= 0) {
    close(g_sess[slot].in_fd);
    g_sess[slot].in_fd = -1;
  }
  return 0;
}

MOONBIT_FFI_EXPORT
int32_t meilin_ssh_alive(int32_t handle) {
  int slot = ssh_check_handle(handle);
  if (slot < 0) return 0;
  int st = 0;
  pid_t r = waitpid(g_sess[slot].pid, &st, WNOHANG);
  if (r == 0) return 1;
  /* 已退出：记录退出码并回收 */
  g_sess[slot].pid = 0;
  if (g_sess[slot].in_fd >= 0) { close(g_sess[slot].in_fd); g_sess[slot].in_fd = -1; }
  if (g_sess[slot].out_fd >= 0) { close(g_sess[slot].out_fd); g_sess[slot].out_fd = -1; }
  return 0;
}

MOONBIT_FFI_EXPORT
int32_t meilin_ssh_close(int32_t handle) {
  int slot = ssh_check_handle(handle);
  if (slot < 0) { ssh_set_error("无效会话句柄"); return -1; }
  pid_t pid = g_sess[slot].pid;
  if (g_sess[slot].in_fd >= 0) { close(g_sess[slot].in_fd); g_sess[slot].in_fd = -1; }
  if (g_sess[slot].out_fd >= 0) { close(g_sess[slot].out_fd); g_sess[slot].out_fd = -1; }
  g_sess[slot].pid = 0;
  if (pid > 0) {
    int st = 0;
    /* 先礼后兵：等待一小段，仍不退出才发 SIGTERM（避免丢未读输出） */
    if (waitpid(pid, &st, WNOHANG) == 0) {
      for (int i = 0; i < 50; i++) {
        if (waitpid(pid, &st, WNOHANG) != 0) break;
        usleep(10000); /* 10ms * 50 = 0.5s */
      }
      if (waitpid(pid, &st, WNOHANG) == 0) {
        kill(pid, SIGTERM);
        while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
      }
    }
    if (WIFEXITED(st)) return WEXITSTATUS(st);
    if (WIFSIGNALED(st)) return 128 + WTERMSIG(st);
  }
  return 0;
}

MOONBIT_FFI_EXPORT
int32_t meilin_ssh_system(moonbit_bytes_t blob) {
  int32_t len = Moonbit_array_length(blob);
  char **argv = NULL, *copy = NULL;
  int argc = ssh_parse_argv(blob, len, &argv, &copy);
  if (argc <= 0) return 255;
  pid_t pid = fork();
  if (pid < 0) {
    ssh_set_error("fork 失败");
    free(argv); free(copy);
    return 255;
  }
  if (pid == 0) {
    /* 继承父进程的 stdio：交互式会话由 ssh 自己接管终端 */
    execvp(argv[0], argv);
    _exit(127);
  }
  int st = 0;
  while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
  free(argv);
  free(copy);
  if (WIFEXITED(st)) return WEXITSTATUS(st);
  if (WIFSIGNALED(st)) return 128 + WTERMSIG(st);
  return 255;
}

MOONBIT_FFI_EXPORT
int32_t meilin_ssh_error(moonbit_bytes_t buf) {
  int32_t cap = Moonbit_array_length(buf);
  int32_t n = (int32_t)strlen(g_error);
  if (n > cap) n = cap;
  if (n > 0) memcpy(buf, g_error, (size_t)n);
  return n;
}
