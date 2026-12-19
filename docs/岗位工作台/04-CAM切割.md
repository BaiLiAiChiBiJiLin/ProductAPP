# 看板 + CAM 切割

[项目开发总览](../../项目开发总览.md) · [上一环节：生产拼版](03-生产拼版.md) · [领导总看板](05-领导总看板.md)

## 工作看板

当前切割岗位在统一的“工作看板”中展示本机流程，包括导入 DXF、切割编程和导出 NC。共享看板暂缺切割队列、产量与设备加工结果。已有 NC 文件或刀路预览只能体现编程阶段。

现有切割岗位流程由 [共享看板查询](../../src-tauri/src/cloud/dashboard.rs) 返回，业务操作在本机完成。

## 模块功能与使用

1. 进入“切割在线编程”，导入 DXF，检查几何、坐标原点和加工轮廓。
2. 使用刀库及加工方案设置刀具、刀序和工艺参数，计算并检查可视化刀路。
3. 预览并导出 NC。可打开已有 NC，用反绘查看原路径及加工轨迹。

拼版导出的 DXF 可作为 CAM 输入。当前通过文件导入完成这一步。

## 架构与交接

| 位置 | 职责 |
| --- | --- |
| [AcrylicCamPage.tsx](../../src/modules/acrylic-cam/AcrylicCamPage.tsx) | 工作区、输入文件、参数、方案、生成与导出。 |
| [cam/](../../src/modules/acrylic-cam/cam/) | DXF 解析、几何、刀路、路径优化、G-code 生成与解析。 |
| [camFileService.ts](../../src/modules/acrylic-cam/camFileService.ts)、[acrylic_cam_io.rs](../../src-tauri/src/acrylic_cam_io.rs) | 文件选择及本机读写接口。 |

相关验证见 [CAM 引擎测试](../../tests/acrylic-cam-engine.test.ts)、[CAM 界面测试](../../tests/acrylic-cam-ui.test.tsx)。拼版产物的格式兼容案例见 [DXF 切割机兼容性对比](../DXF切割机兼容性对比-2026-10-23.md)。

## 后续中台需求

确定切割岗位如何接收拼版产物、核对文件版本和板数、回写编程结果并关联 NC 产物。若未来要统计实际加工完成，需要来自操作人员或设备的完成记录。刀库维护、加工参数修改和产物导出可分别授权。
