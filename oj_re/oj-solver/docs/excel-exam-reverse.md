# Excel 赛道答题 / 提交 / 检测 —— 前端全链路逆向

来源：`https://oj.52jingsai.com/exam_jts_office/`（paper_id=48028，2026 第八届 NCCCU Excel 模拟练习）
产物：`/tmp/oj-excel-assets/`（15 个外部脚本 + 1 个内联块 29KB + HTML 40KB）

---

## 一、页面骨架

| 页面 | 作用 |
|---|---|
| `video.html` | 考前摄像头检测 + 拍照上传（`/index/File/upload`）|
| `videoMobile.html` | 手机作为第二摄像头（carema_type=2 时）|
| `examNotice.html` | 考试须知 + 选择进入 客观题/主观题 段 |
| `answer_oj.html` | **正式答题页**（本次逆向主体）|
| `result.html` | 交卷后成绩页 |
| `invigilate.html?id=&uid=` | 监考页（二维码指向这里）|

`answer_oj.html` 的脚本加载顺序（决定可 hook 的时机）：

```
jquery-3.4.1 → layui → sessionStorageWithExpiry → md5
→ utils.js → common.js → qrcode → qrcodeManager
→ camera → screenRecorder → pageLeaveTracker → fullscreen
→ watermarkManager → monitoring → codemirror → 内联主逻辑(29KB)
```

关键脚本体积：`utils.js` 43KB（题型渲染）、内联块 31KB（业务主流程）、`monitoring.js` 5.7KB（编排器）。

---

## 二、答题流程

### 2.1 启动序列

```
$(function)
 └─ detectNavigationType()  ← 用 performance.navigation 判断是否刷新/回退
     reload / back_forward → is_jump = 0
     其他（新进入）        → is_jump = 1
 └─ sessionStorage['exam_visited'] = 'true'   ← 只写不校验
 └─ applyAntiCopyProtection()  ← 全部被注释掉，实际不生效
 └─ paper()
```

`paper()` 的实际动作：

1. `POST /index/Exam/paper` 取试卷
2. 状态闸门：
   - `status === 0` → “请从正确链接进入”，`history.back()`
   - `status === -1` → “您已缺考”
   - `status === 2 || 3` → “您已交卷”，跳 `result.html`
3. `card()` → `POST /index/Exam/cardPaper {is_jump}`，结果写 `sessionStorage['card']`（TTL 5400s）
4. `user(title)` → `POST /index/User/user`，拿姓名生成水印 `姓名-试卷标题`
5. `initCountdown(rated_end_time - now_time)` ← **倒计时完全用服务端下发的时间差**
6. 校验 `question_type` 与 `objective_status/subjective_status`，已交的段禁止重进
7. `MonitoringOrchestrator.init(paperData)` 启动监考

### 2.2 题型渲染分派（`question(id)`）

| type | 渲染函数 | 作答控件 | 提交后 `anwer` 存的格式 |
|---|---|---|---|
| 1 单选 | `singleChoiceQuestion` | `.question_keguan input[name=answer]` radio | `"A"`（join(',')）|
| 2 多选 | `multipleChoiceQuestions` | 同名 checkbox | `"A,B"` |
| 3 判断 | `singleChoiceQuestion` | 同上 radio | `"A"` |
| 5 填空 | `blanksChoiceQuestion` | `.fill_item input` | 数组 → join(',') |
| 4 编程 | `programmingQuestions` | CodeMirror | `{language, code}` |
| 8 图片 | `imageUploadQuestion` | `#answerImage_{qid}` | URL 字符串 |
| 9 实操 | `fileUploadQuestion` | `#answerFile_{qid}` | `JSON.stringify({title,fileurl})` |

**只有 type 1/2/3/5 会触发全屏**：`handleQuestionTypeChange(type)` 里 `needsFullscreen = [1,2,3,5].includes(type)`。
编程题（4）和实操题（9）自动关闭全屏 + 关闭切屏监控 —— 这是设计上留给“本地 IDE 作答”的口子。

### 2.3 答题卡与导航

```js
// handleQuestionNavigation
if (type == 4 || type == 9) {
    nextIndex = currentIndex + 1;             // 逐题，不看 status
} else {
    while (cardData[nextIndex].status === 1) nextIndex++;  // 跳过已答
}
```

答题卡状态 `card[i].status`：0 未答 / 1 已答。**只存在前端 sessionStorage，刷新后以 `cardPaper` 重新下发为准。**

---

## 三、提交链路

### 3.1 `collectAnswer()` 的五条分支

```js
type 4: { language: $('#codeSelection').val(), code: editorInstance.getValue() }
        ← code 为空直接 return（不提交）
type 8: answer = $('#answerImage_' + qid).val()          // 上传后的 URL
type 9: answer = JSON.parse($('#answerFile_' + qid).val())  // {title, fileurl}
type 2: answer = 所有勾选 value 数组，空则 return
type 5: answer = [每个填空的 trim()]，全空 return
其他(1/3): answer = [selected.val()]，空则 return
统一返回 { qid, type, answer }
```

### 3.2 `submitAnswer()`

```
① MonitoringOrchestrator.checkCameraStatus()   ← 摄像头没活直接 return，不给提交
② MonitoringOrchestrator.checkScreenStatus()   ← 屏幕共享没活直接 return
③ collectAnswer()
④ type === 4 时额外闸门：
     30 秒限流（sessionStorage['lastSubmitAnswerTime']）
     弹确认框“提交功能限制五秒钟提交一次”
⑤ POST /index/Submit/submitAnswer   ← postJSON，Content-Type: application/json
⑥ 成功 → 改 sessionStorage['card'][i].status = 1、.anwer = 值
              → handleQuestionNavigation 自动跳到下一题
```

**提交接口报文**（`postJSON`，即 `Content-Type: application/json`）：

```json
{"qid": 4247, "type": 1, "answer": ["A"]}
{"qid": 6375, "type": 9, "answer": {"title":"xxx.xlsx","fileurl":"https://..."}}
{"qid": 999,  "type": 4, "answer": {"language":"cpp","code":"..."}}
```

对比：其他接口（paper/cardPaper/questionInfo/submitPaper）全是 `application/x-www-form-urlencoded`。
**只有 `submitAnswer` 和 `submitCode` 走 JSON body。**

### 3.3 编程题：运行 vs 提交

| 动作 | 接口 | 限流 | 轮询 |
|---|---|---|---|
| 在线运行 `submitCompile()` | `POST /index/Submit/submitCode {qid,language,code,input}` | 5 秒（`submitInterval`）| `POST /index/Submit/getCodeResult {custom_id}`，5 秒/次 |
| 正式提交 `submitAnswer()` | `POST /index/Submit/submitAnswer` | 30 秒（`submitAnswerInterval`）| `POST /index/Submit/getCodeAnswerResult {custom_id}`，5 秒/次 |

轮询返回 `code === 201` 继续等，`200` 出结果。评测结果字段：`score / time / memory / parsed_details.list[{num,score,info,time,memory}]`。

### 3.4 交卷 `submitHand(force)`

```js
force === 1（倒计时到点自动触发）：
    layer.msg('您已超时，正在交卷！')
    setTimeout(1500) → POST /index/Submit/submitPaper {}
否则：
    检查 cardData.some(item => item.status == 0) → 弹“您还有未作答的题目”
    确认 → POST /index/Submit/submitPaper {}
响应：
    data.all_done === true  → 跳 result.html
    否则                    → 跳 examNotice.html（还有另一段没交）
    code === 400            → history.back()
```

**倒计时归零是纯前端行为**：`initCountdown` 里 `remaining--`，`<= 0` 时 `submitHand(1)`。

---

## 四、监考检测体系

### 4.1 编排器 `MonitoringOrchestrator.init(paperData)`

按试卷开关逐个实例化，`is_screenshot` 是全局总闸：

| 开关 | 条件 | 模块 |
|---|---|---|
| `is_screenshot` | `=== 1` | `FullscreenManager`（`fullscreenGlobalEnabled`）|
| `is_jump` | `=== 1 && is_screenshot === 1` | `PageLeaveTracker` |
| `is_carema` | `=== 1` | `CameraManager`（200×138 悬浮窗，可拖动）|
| `is_screenrecording` | `=== 1` | `ScreenRecorderManager` |
| `carema_type` | `=== 2`（且 is_carema=1）| `QRCodeManager`，二维码内容：`https://oj.52jingsai.com/exam_jts_program/invigilate.html?id={paperId}&uid={uid}` |

注意二维码 URL 里写死的是 `exam_jts_program`，Excel 卷（office）也指向 program —— 服务端同一套监考页。

### 4.2 三个上报通道

| 事件 | 接口 | 报文 | 防抖 |
|---|---|---|---|
| 退出全屏 | `POST /index/exam/exitPaper` | `{type:1, qid}` | 3000ms |
| 离开页面（切标签/失焦） | `POST /index/exam/exitPaper` | `{type:2, qid}` | 3000ms |
| 摄像头截图 | `POST /index/File/uploadScreenshot` | FormData：`image`(jpg)、`qid`、`type=1` | 见下 |
| 屏幕录像 | `POST /index/File/uploadScreenshot` | FormData：`image`(webm)、`qid`、`type=3` | 见下 |

实测 `exitPaper` 返回：`{"code":200,"msg":"记录成功","data":1}`

### 4.3 摄像头行为（`camera.js`）

- `getUserMedia({video:{width:640,height:480,facingMode:"user"}})`
- 调度：**每 2–3 分钟随机**（`_getRandomDelay`: min=2min, max=3min）
- 下次时间写 `localStorage['camera_next_capture']`，刷新页面后按存量时间继续，不会重置
- 截图：canvas 按 `scaleFactor=0.5` 缩放 → jpeg 质量 0.3 → 若 >10KB 再压到 0.1
- 上传字段 `type=1`
- 摄像头流 `track.onended` → 弹警告框，阻断提交

### 4.4 屏幕录制（`screenRecorder.js`）

- `getDisplayMedia({video:{cursor:"always",displaySurface:"monitor"}})`
- 调度：**每 3–4 分钟随机**，`localStorage['screen_next_capture']`
- 每次录 **5 秒**（`MediaRecorder.start()` → `setTimeout(stop, 5000)`）
- 单文件 >10MB 直接丢弃
- 上传字段 `type=3`，webm
- 成功后写 `localStorage['screen_last_recording']`

### 4.5 切屏追踪（`pageLeaveTracker.js`）

```js
document.addEventListener('visibilitychange')  → document.hidden 时算一次
window.addEventListener('blur')               → 500ms 后仍未 focus 且未 hidden 才计数
COOL_DOWN_MS = 2000    // 警告冷却
BLUR_DELAY_MS = 500    // 失焦判定延迟
reportCooldown = 3000  // 上报冷却
```

**关键细节**：申请屏幕共享时（`getDisplayMedia`）会 `pauseWarnings()`，成功后 `resumeWarnings()`。
这是唯一的内建豁免点 —— 屏幕共享授权弹窗本身不算切屏。

### 4.6 全屏（`fullscreen.js`）

- `exitCount` 只在前端累加，**没有随全屏退出上报**
- 退出全屏 → 遮罩 + `layer.open` 警告“超过5次将直接交卷”
- **但前端代码里没有实现“5 次强制交卷”的逻辑** —— 只有文案，实际强制交卷靠服务端

### 4.7 水印（`watermarkManager.js`）

`姓名-试卷标题`，`color:#2b3a4a`，`alpha:0.42`，`fontsize:14px`，`angle:-25deg`，`density:'low'`。
只在 DOM 里铺 div，不随截图/录屏嵌入（截图只截 video 元素）。

### 4.8 防护实际强度

| 项 | 实现状态 |
|---|---|
| 右键 / 复制 / 剪切 / 选中 / 拖拽拦截 | **全部被注释掉，完全不生效** |
| 水印 | 仅 DOM 遮罩，可通过 CSS 隐藏 |
| 全屏强制 | 只有遮罩 + 文案，无前端强交逻辑 |
| 摄像头/录屏状态校验 | 只在 `submitAnswer()` 入口，`submitPaper` 不走这个检查 |
| 截图内容 | 只截摄像头画面，不含屏幕 |

---

## 五、扣分与计分

`/index/Exam/paper` 返回的相关字段：

| 字段 | 实测值（Excel 卷）| 含义 |
|---|---|---|
| `is_jump` | 1 | 切屏检测总开关 |
| `jump_del_score` | `"0.00"` | 每次切屏扣分（本卷 0）|
| `deduct` | 0 | 已扣次数 |
| `deduct_score` | `"0.00"` | 已扣总分 |
| `score` | `"0.00"` | 总分 |
| `objective_score` / `subjective_score` | `"0.00"` | 分项得分 |
| `duration` | 3600 | 秒 |
| `rated_end_time` | 1795582875 | 交卷截止（服务端时间戳）|
| `now_time` | 与客户端时间**完全一致**（diff=0）| 服务端当前时间 |

**扣分是纯服务端行为**：前端只负责上报 `exitPaper`，扣多少、扣几次全由后端按 `jump_del_score` 与上报次数算，前端收不到任何回执字段。
全屏退出次数（`exitCount`）只在前端内存里，刷新即归零。

---

## 六、可干扰点清单（按性价比排序）

1. **`is_jump` 由前端算**：`detectNavigationType()` 看 `performance.navigation.type`。刷新进入 → `is_jump=0`，`cardPaper` 就传 `is_jump:0`，服务端据此可能放宽切屏判定。
2. **`sessionStorage['card']` 是唯一的状态源**：`status`/`anwer` 全在前端，刷新后以 `cardPaper` 为准，但导航逻辑（跳过已答题）依赖它。
3. **屏幕共享授权时暂停警告**：`pauseWarnings/resumeWarnings` 是公开方法，可反复调用。
4. **摄像头/录屏调度时间存 localStorage**：改 `camera_next_capture` / `screen_next_capture` 可以把下一次截图/录像推到任意时间。
5. **全屏只在 type 1/2/3/5 开启**：跳到 type 4/9 会自动关全屏与切屏监控。
6. **`submitPaper` 不做摄像头/录屏校验**：只有 `submitAnswer` 做。
7. **倒计时纯前端**：`initCountdown` 的 `remaining` 只受初始 `rated_end_time - now_time` 影响，之后每秒自减，不向服务端对时。
8. **`exitPaper` 上报有 3 秒冷却**：快速连续切屏只会上报一次。
9. **`applyAntiCopyProtection` 全注释**：复制粘贴完全自由。
10. **`uploadScreenshot` 的 `type` 字段由前端指定**：1=摄像头、3=录屏，服务端按 type 归类存储。

---

## 七、接口总表

| 接口 | 方法 | Content-Type | 用途 |
|---|---|---|---|
| `/index/Exam/paper` | POST | form | 试卷信息 / 状态 / 扣分 |
| `/index/Exam/startAndAnswerPaper` | POST | **JSON** `{type}` | 开考并进入指定段 |
| `/index/Exam/cardPaper` | POST | form `{is_jump}` | 答题卡 |
| `/index/Exam/questionInfo` | POST | form `{id}` | 单题 |
| `/index/Submit/submitAnswer` | POST | **JSON** | 提交答案 |
| `/index/Submit/submitCode` | POST | **JSON** | 在线运行 |
| `/index/Submit/getCodeResult` | POST | form `{custom_id}` | 运行结果轮询 |
| `/index/Submit/getCodeAnswerResult` | POST | form `{custom_id}` | 提交后评测轮询 |
| `/index/Submit/submitPaper` | POST | form `{}` | 交卷 |
| `/index/exam/exitPaper` | POST | **JSON** `{type,qid}` | 切屏/退全屏上报 |
| `/index/File/upload` | POST | multipart | 考前拍照 |
| `/index/File/uploadScreenshot` | POST | multipart | 摄像头截图(1) / 录屏(3) |
| `/index/File/uploadFile` | POST | multipart `file,qid` | 图片题(8)/实操题(9) 附件 |
| `/index/User/user` | POST | form | 用户名（水印）|

---

## 八、与 ori 预设程序的差异

`core/paper.mjs` 现在覆盖了取题三件套 + 开考，但**未覆盖**：

- `exitPaper` / `uploadScreenshot` 的上报（如果要做监控侧对抗或复现）
- `submitAnswer` 的 JSON body 格式（当前程序只拉不交）
- `submitPaper` 交卷
- type 8 图片题、type 9 实操题的附件下载（`attachment` 字段已有，未做下载）
