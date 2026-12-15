# Editor 图稿处理 Cargo 包

`editor-artwork-sdk` 提供文件转换、PNG 无损压缩、巡边、加孔、插口和白墨。Windows x64 交付压缩包包含 Rust 源码、独立转换器和依赖。安装完成后可以离线处理。

## Cargo 接入

解压后保留 `desktop-artwork-sdk/` 和同级的 `backend/` 目录。后者只包含三项几何 crate 和转换器构建所用的源文件。

```toml
[dependencies]
editor-artwork-sdk = { path = "../editor-artwork-sdk-0.1.1-windows-x64/desktop-artwork-sdk" }
```

路径相对于桌面项目的 `Cargo.toml`。将 `desktop-artwork-sdk/runtime/editor-artwork-converter/` 整个目录作为桌面安装包资源发布。运行时向 `Converter::new` 传入该目录里 `editor-artwork-converter.exe` 的绝对路径。同目录的 `_internal/` 包含 PDFium、Pillow 和 PSD 转换器所需的文件。

## 单文件处理顺序

1. `Converter::normalize_path` 根据扩展名读取文件并转换到 PNG。已有字节可以调用 `normalize(bytes, ArtworkFormat)`。
2. `prepare_png(normalized, Compression::Lossless)` 执行原生 Oxipng 压缩。只有输出更小且像素样本、色彩、透明度和非 IDAT 块保持一致时才采用压缩结果。`Compression::Disabled` 可显式跳过压缩。
3. `process_geometry(&prepared, &params)` 巡边并合并孔位或插口，返回带原图的独立 SVG，以及图稿在 SVG 中的实际尺寸和位置。
4. `generate_white_ink(&prepared, custom_mask, result.artwork, &params)` 按上述实际尺寸生成原始／内缩白墨 PNG。白墨蒙版独立返回，应用可按返回的图稿位置和导出不透明度叠放。

六种输入共用同一个顺序。PNG 保留原文件数据进入压缩步骤，JPEG / WebP 读取第一帧并应用 EXIF 方向，PSD 读取合并图像，PDF / PDF 兼容 AI 透明渲染首页，最高 300 DPI。PSD 须包含兼容合并图像，AI 须包含有效的 PDF 兼容内容。PDF 最多 100 页，带表单的文件须先扁平化。输入最多 35 MiB、单边最多 12,000 像素、总像素最多 4,000 万，转换出的 PNG 最多 12 MiB。转换器进程默认超时 300 秒，可通过 `Converter::with_timeout` 设置。

在解压目录下可运行自带示例，具体加工参数见 [示例源码](examples/process.rs)。

```powershell
cargo run --locked --manifest-path desktop-artwork-sdk/Cargo.toml --example process -- `
  desktop-artwork-sdk/runtime/editor-artwork-converter/editor-artwork-converter.exe `
  .\example.psd .\processed
```

示例输出 `artwork.png`、`cutline.svg`、`white-ink-base.png` 和 `white-ink-contracted.png`。实际应用可按需选择输出。

## 巡边、圆孔、插口参数

使用 `GeometryParams`。物理尺寸、偏移、孔坐标、孔径及线宽均以毫米为单位。Rust 中的 `Default` 用于初始化其余字段，调用时需明确传入下表的必填项。

| 参数 | 用途与默认值 |
| --- | --- |
| `mode` | 必填。`outline` 仅巡边，`outline_and_holes` / `holes` 巡边并加孔，`outline_and_standee` / `standee` 巡边并处理插口。 |
| `outline_shape` | 必填。`customize` 按透明度巡边，也可传 `circle`、`heart`、`rectangle` 等预设。预设在 `outline_shapes::PRESETS` 和 `tinplate::TINPLATE_PRESETS`。 |
| `width_mm`、`height_mm` | 必填，原图在加工坐标系中的物理宽高，均为有限正数。 |
| `target_width_mm`、`target_height_mm` | 可选成品尺寸，需要同时提供，均为有限正数。图稿适配后的实际宽高通过 `GeometryOutput::artwork` 返回。 |
| `outline_offset_mm`、`alpha_threshold` | 外扩默认 2 mm，透明度阈值默认 127，范围 0–255。 |
| `tool_diameter_mm`、`smoothing_mm` | 刀具直径默认 2 mm，平滑量默认 0.02 mm，均为非负数。 |
| `bridge_width_mm` | `customize` 模式下连接分离轮廓的桥宽，默认 5 mm。传 0 可关闭自动连接，须为有限非负数。显式参数优先于 `editor_config.contour.bridge_width_mm`。 |
| `stroke_width_mm`、`stroke_color` | SVG 路径线宽默认 0.076 mm，范围大于 0 且不超过 10。颜色默认 `#FF0000`，使用 `#RRGGBB`。马口铁三层沿用固定颜色，仍可设线宽。SVG 线宽与加工几何的外扩量分别控制。 |
| `image_offset_x_mm`、`image_offset_y_mm` | 图稿在预设形状中的偏移，默认 0，会按边界夹紧。透明轮廓模式保持图稿与轮廓对齐。 |
| `tinplate_cut_offset_mm`、`tinplate_bleed_offset_mm` | 马口铁专用裁切与出血偏移，默认分别为 6 和 1.5 mm。 |
| `hole_diameter_mm`、`hole_edge_clearance_mm` | 自动圆孔的孔径、边距，默认分别为 3.5 和 2 mm。孔径为 0 可禁用圆孔。 |
| `hole_outer_diameter_mm` | 可选的孔外径，至少等于内径。提供时以 `(外径 - 内径) / 2` 为边距。 |
| `standee_width_mm`、`standee_height_mm`、`standee_step_height_mm` | 自动插口的宽度、总高度和台阶高度，默认输入分别为 15.6、5.5、4 mm。算法按轮廓吸附，最终总高度还受台阶和圆角所需的最小高度约束。 |
| `holes` | 可选的显式孔位列表。圆孔用 `HoleKind::Round` 和 `x`、`y`、`diameter_mm`、`edge_clearance_mm`。插口用 `HoleKind::Standee` 和 `x`、`y`、`width_mm`、`height_mm`、`step_height_mm`、`edge_clearance_mm`，按算法吸附到轮廓；SVG 的 `hole-positions` 元数据提供最终位置。每条位置相对于图稿局部坐标，原点在图稿左上，X 向右、Y 向下。 |
| `editor_config` | 可选 `GeometryConfig`，可给自动圆孔和插口提供尺寸及位置预设，孔位比例预设使用 0–1。普通轮廓的外扩和线条设置请在 `GeometryParams` 对应字段中传入。 |

孔、插口的轮廓是切割总路径的一部分，使用同一 `stroke_color` 和 `stroke_width_mm`。台阶或边距的参数决定切割路径形状，线宽只改变 SVG 描边。

## 白墨参数

| 参数 | 用途与默认值 |
| --- | --- |
| `enabled` | 默认 `true`，关闭时返回 `None`。 |
| `contract` | 默认 `true`，是否启用内缩。 |
| `contract_mm` | 默认 0.1 mm，范围 0–5 mm，0 表示保留原蒙版。 |
| `export_opacity` | 默认 0.38，范围 0–1。作为摆放蒙版时的图层不透明度返回。 |
| `artwork` | 默认传入上一步的 `GeometryOutput::artwork`，用于定位蒙版和按实际宽高计算内缩。如果应用自行摆放，也可显式提供毫米位置及尺寸。 |
| `custom_mask` | 缺省取图稿 Alpha 通道。自定义时传入等像素宽高的已准备 PNG，要求透明底上的纯黑图案。 |

PNG 蒙版的像素颜色为白色，透明度来自原图或所给的自定义蒙版。白墨是栅格蒙版，无独立的路径描边色或描边线宽。

## 并发

桌面 Rust 管理批次队列、活动任务数和取消。建议先用两个后台工作线程，一次只读入各自正在处理的文件，完成后逐张写盘并释放内存。多个调用可以共享 `Converter`；每次文档转换启动独立进程，因此 PDFium 实例不跨任务共享。取消批次时停止取新任务，已启动的单文件转换由配置的超时约束。压缩单线程运行，由外部工作线程并行不同图片。

## 构建说明

仓库里可用 PowerShell 7 运行 `desktop-artwork-sdk/package-windows.ps1`，重建 Windows x64 交付包。脚本使用 Python 3.13 x64 构建独立转换器，并从当前 Editor 工作区打包几何源码。桌面运行时使用随包的转换器。转换器复用 Editor 的原生 PDF／PSD 参考实现，JPEG／WebP 使用 Pillow。与网页 WASM 的色彩处理、字体环境及 PNG 编码可能有差异。白墨是后端算法的随包快照，白墨有更新时需同步。
