# 前端目录约定

本文件继承仓库根目录的 AGENTS.md，适用于 apps/desktop/ 下的 Vue、TypeScript、样式、前端测试和构建配置。修改前先阅读根文件，再按目标文件继续查找更深层级的约定。

## 目录与模块

- apps/desktop/src/lib/ 按产品或运行时领域组织代码。新模块放入现有领域目录，不要在 src/lib/ 根目录新增零散文件。
- 跨领域的通用逻辑放入 common/，Tauri、HTTP、平台、存储和传输桥接放入 backend/。业务组件不要复制这些桥接逻辑。
- 单元测试放在 apps/desktop/src/lib/__tests__/<domain>/，目录结构与源码保持镜像。组件挂载测试使用 .component.spec.ts 后缀。
- 需要新增领域目录时，先更新 apps/desktop/src/lib/README.md，并说明它的职责和测试位置。

## Vue 与 TypeScript

- 组件使用 script setup lang="ts"，通过泛型 defineProps 和 defineEmits 声明接口。
- 复用 reka-ui、shadcn-vue 和 apps/desktop/src/components/ui/ 的基础组件。图标统一使用 @lucide/vue。
- 用户可见文本使用 vue-i18n。新增词条以 apps/desktop/src/i18n/locales/en.ts 为基准，并同步各语言文件的结构。
- 类型导入优先使用 import type。路径别名统一使用 @/*。保持严格 TypeScript 约束，不通过放宽类型或静默断言隐藏问题。
- 样式优先使用设计 Token 和语义化 Tailwind 类。只有在覆盖第三方 DOM 或实现特定关键帧时才使用局部样式，并引用 CSS 变量。

## 跨端与兼容性

- 同一前端同时运行于 Tauri 桌面端与普通 HTTP Web 环境。不要假设 window.__TAURI__、安全上下文 API 或浏览器专属能力始终存在。
- 生成 UUID 等跨端能力使用 @/lib/common/utils 的共享实现。平台差异应收敛在 backend/ 桥接层。
- 新增布局、布尔配置或偏好设置时，默认值保持当前行为。已有用户配置缺少新字段时，读取逻辑应得到与旧版本一致的结果。
- 不要只在 UI 层隐藏危险操作。涉及查询执行、写入解锁、Schema Diff 或权限的能力必须依赖后端安全校验。

## UI 变更交付

- UI 变更需要说明影响的桌面端、Web 端和响应式尺寸。关键状态应包含加载、空数据、错误和权限受限场景，适用时再补充交互反馈。
- 包含 UI 变更的 PR 必须添加截图或 GIF。截图应能看出变更前后和关键操作结果，不能只放局部代码截图。
- 测试应断言用户可观察的渲染、状态、错误或事件。不要通过正则或源码字符串锁定 CSS 类名、局部变量名、模板片段或内部调用拼写。

## 生成文件与验证

- 连接类型和 Profile 的源文件位于 plugins/connection-types/。修改后使用根目录约定的同步命令，不能手改 src/types/generated/ 下的产物。
- 除非任务明确要求，不主动运行前端测试、Lint、类型检查、格式化或构建。需要运行时，只执行与改动范围匹配的命令，并报告实际结果。
