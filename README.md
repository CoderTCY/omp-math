# omp-math

在 [Oh My Pi](https://github.com/can1357/oh-my-pi)（OMP）的终端界面中，将助手回复里的 LaTeX 公式渲染为图片。使用本地 MathJax 排版，支持流式回复、公式预览和复制源码。

## 安装

需要 Git、Bun 和 OMP。完整的行内和独立公式渲染需要支持 Kitty Unicode 占位符的终端，例如 Rio。已在 OMP 19.8.1 上验证。

在终端执行以下命令，将插件安装到 OMP 默认的用户扩展目录：

```sh
git clone https://codeberg.org/CoderTCY/omp-math.git ~/.omp/agent/extensions/omp-math
cd ~/.omp/agent/extensions/omp-math
bun install --frozen-lockfile
```

重新启动 OMP，输入 `/math doctor` 检查加载状态。已通过上述方式安装时，在扩展目录执行 `git pull --ff-only` 和 `bun install --frozen-lockfile` 即可更新。不要再用 `-e` 加载同一份扩展。

## 使用

让助手在正文中用 `$E=mc^2$` 表示行内公式，或将独立公式单独成段，例如：

```tex
$$
\int_0^1 x^2\,\mathrm{d}x = \frac{1}{3}
$$
```

代码块里的示例保留原样。行内公式必须放得下一行；过高、过宽或不支持的表达式保留 OMP 原生显示。终端不支持 Kitty 占位符时，如果 OMP 支持图片且启用了 SVG 渲染，独立公式会在回复完成后尝试以 SVG 显示。

输入 `/math` 后按空格查看子命令，输入前缀后按 Tab 补全。例如 `/math cache c` 可补全为 `/math cache clear`。

| 命令 | 功能 |
| --- | --- |
| `/math` | 浏览最近一条含公式的回复 |
| `/math source` | 从 LaTeX 源码视图打开浏览器 |
| `/math toggle` | 临时开关回复中的公式图片，不修改配置文件 |
| `/math calibrate` | 校准行内公式与周围文字的基线和大小 |
| `/math doctor` | 查看渲染开关、终端能力、图片预算和缓存状态 |
| `/math cache clear` | 清空内存和磁盘公式缓存，重新渲染 |

预览时，`←` / `→` 切换公式，`+` / `-` 缩放，`S` 切换源码，`Y` 复制 LaTeX，`Esc` 或 `Q` 退出。OMP 支持点击链接时，也可以直接点击公式打开预览。

校准时，`↑` / `↓` 调整基线，`+` / `-` 调整大小，`Enter` 写入插件目录下的 `math.toml`，`Esc` 取消。

## 配置与排障

编辑扩展目录中的 [math.toml](math.toml) 后重启 OMP。更新前请保留自己的校准值。

- `[math]`：`enabled` 控制默认开关，`streaming` 控制生成期间是否渲染。`backend = "auto"` 优先使用 OMP 的图片管理器，让公式和正文在清屏后一起恢复；`host` 只使用宿主，`direct` 由插件直接发送 Kitty 图片。直连模式在历史重绘时可能短暂留白。
- `[math.inline]`：`baseline`、`scale`、`min-scale` 和 `max-columns` 控制行内公式的位置、缩放和宽度。
- `[math.display]`：`alignment` 可选 `center` 或 `left`；`scale` 和 `max-rows` 控制独立公式大小。`[math.atlas]` 的 `columns` 和 `rows` 限制单张图集的尺寸，不是每条回复的公式数量上限。
- `[math.cache]`：默认使用 32 MiB 内存，关闭磁盘缓存。设置 `persist = true` 后，公式图片会保存在插件的 `.cache/` 目录中，容量由 `disk-mb` 控制。
- `[math.interaction]`：设置 `enabled = false` 可禁用点击预览。

如果只看到普通文本，先运行 `/math doctor`，确认插件为 `on`，且 `assistantText` 和 `images` 都为 `true`。如果显示 `no placeholders`，检查终端的 Kitty 占位符支持。如果出现空白或残缺图片，记录终端版本、`/math doctor` 输出，以及滚动或调整窗口大小后是否恢复；可用 `/math source` 查看原式。
