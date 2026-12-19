# 共享规范（MIT）

本目录是 Usevian Studio 与渲染服务（`usevian-studio-render`，AGPL-3.0）之间**唯一**共享的内容（开发文档 SD12）：

| 文件 | 内容 |
| --- | --- |
| `时间轴与文字层规范.md` | 合成清单 v1 各字段的语义、时间轴与取帧规则、坐标与取整、转场与运镜与缓动的公式、文字层与音频规则 |
| `timeline-vectors.json` | 测试向量：输入与期望输出。两端各自实现后用它验证 |
| `manifest.schema.json` | 合成清单 v1 的 JSON Schema。由 `packages/manifest` 的类型生成，生成后复制到这里（X2 完成后才有） |

本目录下的文件按 MIT 许可提供：

```
Copyright (c) 2026 Usevian

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

维护：只由总负责人修改。改动后同步到渲染服务仓库的 `spec/` 与 `schema/`，两边各自的测试都要重新跑过。规范只能在版本号提升时做不兼容的改动。
