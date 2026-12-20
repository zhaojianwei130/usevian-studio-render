# R1-L06b：Linux 下的基准采样与计时（R1-L06 的返工）

## 背景

总负责人在 Docker 镜像里（Debian trixie、FFmpeg 7.1.6、2 CPU、4 GiB，负载很高）跑了

```sh
node dist/cli/bench-manifest.js --matrix
```

原始输出在 `tasks/evidence/R1-L06b-docker-matrix.jsonl`。Linux 上暴露了两个问题。macOS 上没有，所以 R1-L06 没测到。

### 问题 1：内存采样中途停止

6 轮里有 5 轮出现 `内存采样停止：无法读取进程 RSS 或名称`，峰值因此严重偏低。例如并发 4 的树峰值只有 137 MB，而唯一完整采样的并发 2 那轮是 939 MB。

`src/cli/bench-memory.ts` 的 `linuxTree`：

- `/proc/<pid>/status` 里没有 `VmRSS`、状态又不是 `Z` 或 `X` 时，直接抛错，整个采样停止。
- 但进程退出时，内核会先释放地址空间（`VmRSS` 行消失），**之后**状态才变成 `Z`。这中间状态可能还是 `R`、`S` 或 `D`。
- 执行器会频繁启动和结束短命的 FFmpeg、ffprobe，100 ms 采样一次，几乎必然碰上。

### 问题 2：解码、编码阶段计时每轮都无效

每轮都有 `stagesMs.decode 计时无效：微秒数超出安全整数范围，疑似回绕`，encode 也一样。

在同一镜像里抓到的 `-benchmark_all` 原始输出见 `tasks/evidence/R1-L06b-linux-benchmark_all.txt`。其中有这样一行：

```text
bench: 18446744073709551587 user        2 sys        0 real decode_video 0:0
```

`18446744073709551587` 是 2^64 − 29：线程 CPU 时间的差值为负，被当作无符号数打印出来了。

- 这一行的 `real` 正常，但完整运行里 `real` 列本身也可能回绕。
- `src/executor/index.ts` 用 `(\d+) real (decode|encode|flush)_video` 取值。只要有一行回绕，`stageTimings` 就把整个阶段标为无效。

## 要做的

1. **采样容忍退出中的进程。**
   - 子进程（不是根进程）的 `status` 缺 `VmRSS` 时，按「正在退出」跳过这一个进程，不抛错。
   - 根进程（Node 自己）缺 `VmRSS` 仍然抛错。
   - `Name` 缺失同理：子进程跳过，根进程报错。
   - `warnings` 里记录被跳过的进程数（合计一个数，不要每次采样记一条）。
2. **回绕的计时行单独丢弃，不作废整个阶段。**
   - 解析 `-benchmark_all` 时，`real` 值 ≥ 2^53（或者无法用安全整数表示）的那一行跳过。
   - 被跳过的行数记进 `warnings`，例如 `stagesMs.decode 跳过 3 行回绕读数`。
   - 阶段仍然输出其余行的累计值。
   - 只有一个阶段的**所有**行都被跳过时，才输出 `null`。
   - 数字解析用 `BigInt` 或者先比较字符串长度，不要先转成 `Number` 再判断：转换时已经丢失精度。
3. 保留 R1-L06 已有的负数、非有限数检查。

## 测试

- `linuxTree`：用临时目录伪造 `/proc`。子进程的 `status` 有 `State: S` 但没有 `VmRSS`，结果里不含它，也不抛错；根进程缺 `VmRSS` 时仍抛错。
- 计时：用证据文件里的那一行，加上一行 `real` 为 `18446744073709551600` 的伪造行，混在正常行里。阶段值等于正常行之和，`warnings` 里有跳过的行数。
- 全部行都回绕时，该阶段为 `null`。

## 你负责的路径

- `src/cli/bench-memory.ts`、`src/cli/bench-timing.ts`
- `src/executor/index.ts`：只改 `-benchmark_all` 的解析
- `src/lib/__tests__/**`：新增用例

## 验收

```
pnpm typecheck
pnpm build
pnpm exec vitest run <你新增或改到的测试文件>
```

## 不要做

不要删除或改写 `tasks/evidence/` 里的文件。
