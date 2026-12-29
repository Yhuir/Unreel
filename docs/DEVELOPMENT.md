# Unreel 技术架构与开发实施文档（v1.1 · 极简高性能版）

- **上游渲染底座**：`openfilm` `0.6.0`（MIT，仅通过独立适配层调用，绝不魔改上游 UI）
- **设计铁律**：**零多余状态机 · 零 SQLite/Redis/R2 重依赖 · 零强填理由校验 · 全栈 TS 严格类型 + 真实验证闭环**

---

## 1. 高性能技术栈（Mac + Windows 同步）

| 层级 | 最终选型 | 关键性能策略 |
| :--- | :--- | :--- |
| **桌面端** | **Electron 45+**（Main + Renderer + `UtilityProcess` 三进程隔离） | 双端统一 Chromium 硬件解码与色彩；`unreel-media://` HTTP 206 Range 零拷贝流式读代理；macOS `vibrancy` + `hiddenInset` / Windows `mica` 原生质感；重计算全放后台进程不阻塞 UI。 |
| **前端** | **React 19 + TypeScript (Strict) + Vite 7 + Tailwind CSS v4 + Zustand + TanStack Virtual** | 播放进度条走 `rAF` + DOM `ref`（**0 React 重绘**）；大列表强制虚拟滚动；缩略图本地 WebP + `decoding="async"`；动画仅用 GPU 合成 `transform` / `opacity`。 |
| **本地引擎** | **Node.js 22+ (ESM/TS) + OpenFilm 0.6.0 原生加速层（Metal/CUDA/VideoToolbox/NVENC/FFmpeg）** | 无 SQLite 原生编译依赖，项目状态直接存项目目录下单个 `unreel.json`；外接盘 I/O 并发限流（2~4 路）防卡死。 |
| **AI 导演层** | **极简 Provider 适配（优先 Antigravity API，兼容 Gemini / OpenAI）** | 优先读取 `ANTIGRAVITY_API_KEY` + `ANTIGRAVITY_BASE_URL`（支持 OpenAI/Gemini 协议），兼容 `GEMINI_API_KEY` / `OPENAI_API_KEY`；离线/无 Key 开发时自动支持本地确定性启发式导演用于真实渲染回归（明确标注，绝不冒充在线模型验证）。 |
| **云端网关** | **TypeScript + Hono (Node 22) + PostgreSQL + Drizzle ORM** | 仅 2 张核心表（`users`、`credit_logs`），原子事务扣分与失败退分；无 Redis、无 R2（首发音乐与 LUT 直接随客户端内置）；全栈共享 Zod 契约。 |

---

## 2. 极简 3 目录仓库结构

```text
Unreel/
├── docs/
│   ├── PRD.md                      # 产品需求文档 (v1.1)
│   └── DEVELOPMENT.md              # 本开发文档 (v1.1)
├── packages/
│   └── core/                       # @unreel/core：契约、OpenFilm 隔离适配、4步流水线、StylePack 资产、CLI
│       ├── src/
│       │   ├── contracts.ts        # 极简 Zod 契约（零强填 rationale/reason）
│       │   ├── openfilm-adapter.ts # OpenFilm 0.6.0 唯一隔离层（工程/代理/渲染/look/响度）
│       │   ├── scanner.ts          # 限流扫描、FFprobe 元数据、HDR 检测、信号分析
│       │   ├── provider.ts         # Antigravity API 优先 + Gemini/OpenAI 兼容 + 本地启发式导演
│       │   ├── compiler.ts         # EditPlan -> OpenFilm film.html + 受控标题页 + 自动混音/防爆音
│       │   ├── pipeline.ts         # 4 步直线流水线：scan -> direct -> compile -> renderAndCheck
│       │   ├── style-pack.ts       # Cinematic Memories 风格包加载器
│       │   └── cli.ts              # 命令行真片生成与质检入口
│       └── assets/
│           └── cinematic-memories/ # 3 套自然 .cube LUT + 3 个极克制 HTML 标题模板 + 标拍测试音乐
├── apps/
│   ├── desktop/                    # Electron 三进程壳 + React 19 极简 3 页消费级客户端
│   └── api/                        # Hono + Drizzle + PostgreSQL 极简统一账号、2 表积分账本与 AI 代理网关
├── package.json
├── pnpm-workspace.yaml
└── tsconfig.base.json              # strict: true, noUncheckedIndexedAccess: true
```

---

## 3. 极简核心契约（移除所有冗余与强填字段）

大模型只负责**选镜头、定入出点、选配乐、填片名**；混音音量、J/L-Cut 淡化、防抖强度、HDR 色调映射全部由确定性编译器统一按高质量规则处理，禁止让模型猜数值或强填理由：

```ts
export const EditShotSchema = z.object({
  slotId: z.string(),
  clipId: z.string(),
  inSec: z.number().nonnegative(),
  outSec: z.number().positive(),
  speed: z.number().min(0.5).max(2.0).default(1),
  alternativeClipIds: z.array(z.string()).max(4).default([]),
});

export const EditPlanSchema = z.object({
  stylePackId: z.string().default('cinematic-memories'),
  gradeId: z.enum(['natural-film', 'warm-nostalgia', 'crisp-urban']).default('natural-film'),
  musicTrackId: z.string(),
  aspectRatio: z.enum(['16:9', '9:16']),
  targetFps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]),
  shots: z.array(EditShotSchema).min(2),
  title: z.object({
    templateId: z.enum(['minimal-opening', 'date-stamp', 'ending-card']),
    primaryText: z.string().max(28),
    secondaryText: z.string().max(36).optional(),
  }).optional(),
});
```

---

## 4. 4 步直线流水线（无重状态机）

1. **Step 1 · `scanDirectory()`（本地限流扫描）**：
   - 原地链接目录（不复制大文件），并发 ≤ 4 调用 `ffprobe` 提取时长、宽高、帧率、色彩传递函数（检测 HLG/PQ HDR）、音轨能量与清晰度/曝光基础信号，结果缓存到项目目录 `unreel.json`；按日期聚类。
2. **Step 2 · `directEditPlan()`（AI 选片与排片）**：
   - 将脱敏后的候选片段摘要 + 均匀抽取的低清关键帧拼图（剥离 EXIF/GPS）+ 内置曲库节拍结构发送给配置的模型（优先 `ANTIGRAVITY_API_KEY`）；
   - 强制校验输出满足 `EditPlanSchema`：所有 `inSec`/`outSec` 严格在素材合法范围内、所有 `must_keep` 必在成片中、仅 `fps >= 50` 素材允许 `speed < 1`、切点自动吸附至音乐重拍（±40ms）。
3. **Step 3 · `compileToOpenFilm()`（确定性编译 `film.html`）**：
   - 生成符合 OpenFilm 规范的 `film.html`：
     - 视频轨按时间首尾精确衔接（共享切点避免小数帧重叠），自动处理手机 HDR → Rec.709 色彩还原与选定 `.cube` LUT 调色；
     - 标题轨挂载受控极简 HTML 页面（`window.film = { frame(t) }`，纯 GPU `transform/opacity` 弹簧缓动，严禁全屏 `backdrop-filter` 防 4K 掉速/OOM）；
     - 音频轨自动保留实拍适度环境音（切点微淡入淡出 20ms 防爆音），叠加已标拍音乐并启用自动语音闪避（`duck: 12`），最后执行 `-14 LUFS` 响度标准化。
4. **Step 4 · `renderAndVerify()`（硬件导出 + 硬质检）**：
   - 调用 OpenFilm 硬件编码管线（Mac VideoToolbox / Win NVENC/QSV/AMF，自动回退 libx264）导出 1080p / 4K Rec.709 MP4；
   - 自动跑 `ffprobe` + 黑帧检测 + 音画时长一致性 + 响度检测，确保 0 黑帧、0 音画错位、色彩标签完整。

---

## 5. 三条代码与质量硬底线

1. **编译零报错**：全仓库 `pnpm typecheck`（TS `strict: true`）与单元测试全绿，严禁 `any` 与静默 `catch {}`。
2. **真实成片端到端验证**：CI / 本地命令输入真实视频素材，必须产出可播放、无黑帧、Rec.709 标签完整、`-14 LUFS` 达标的真实 MP4，并抽帧人工/视觉确认排版与调色无瑕疵。
3. **跨模型独立只读审阅**：每个开发阶段完成后，由独立跨模型只读审阅者核对全量 Diff、边界安全与性能隐患，关闭所有 `blocker/major` 后再本地提交。

---

## 6. 四阶段连续施工路线

- **Sprint 1 + 2（`packages/core`）**：搭好 3 目录 Monorepo、接入 OpenFilm `0.6.0`、实现 Antigravity API 优先的多模型 Provider + 本地启发式回退、精雕 `Cinematic Memories` 风格包（3 套自然 `.cube` LUT + 3 个极克制标题组件 + 标拍音乐）、拉取 CC0 真实旅行实拍素材并渲染出真实高质量 MP4 成片 + 独立审阅闭环。
- **Sprint 3（`apps/desktop`）**：Electron 三进程极简高性能客户端（`unreel-media://` 流式 Range 播放、`vibrancy/mica` 原生质感、3 个极简页面、虚拟滚动、0 重绘播放条、换备选镜头/删片段/必留/改片名/一键导出）+ 构建与界面实测 + 独立审阅闭环。
- **Sprint 4（`apps/api`）**：Hono + Drizzle + PostgreSQL 极简统一账号、2 表原子积分扣退账本与 Antigravity/Gemini/OpenAI 代理网关 + 全量并发幂等测试 + 终审与本地提交。
