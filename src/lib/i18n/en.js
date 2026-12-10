// en 界面词条（自 src/lib/i18n.js DICT.en 段机械拆出，内容原样未改）
// 仅供 src/lib/i18n.js 门面聚合；新增语言词条请建 src/lib/i18n/<code>.js
export const DICT = {
    // 侧边栏
    // 第一百七十六次：去掉 🦫（Win10 无字形），小图标改由 brandIconSVG() 内联
    'tab.subtitle': '🎬 Subtitles',
    'tab.words': '📖 Vocabulary',
    'tab.learn': '📱 Learn',
    // 272次：query 标签（learn 改名）+ 搜索栏文案 + 底部 learn 按钮
    // 275次：占位符按用户裁定固定为 query...（不随语言分叉）
    // 276次：标签文字去掉放大镜（用户"标签query移走放大镜"）
    'tab.query': 'Query',
    'ws.queryPh': 'query word for translations...',
    'ws.queryTip': 'Type above and press Enter (or 🔍); results render like the right-click lookup.',
    'btn.learn': 'Learn',
    'tool.rank': 'Rank',
    'tool.annotation': 'Annotation',
    'tool.detail': 'Detail',
    'tool.export': 'Word List',
    'btn.copy': '📋 Copy',
    'btn.danmaku': '🎯 Danmaku',
    // 第398次：btn.downloadAudio 随下载音频按钮退役删除
    // 第一百七十一次：💬 让位给 Chat 按钮，评论按钮改用 📝
    'btn.comment': '📝 Comment',
    'btn.chat': '💬 Chat',
    // 308次：查询卡片 footer 中部"插入页面"按钮（th/panel.js show in page）
    'btn.showInPage': 'Show in page',
    // 309次：show in page 插入结果卡片内反馈行（panel.js showInsertFeedback）
    'th.insertOk': 'Inserted into page',
    'th.insertNoDef': 'Definition not ready',
    'th.insertNoAnchor': 'Page anchor lost, selection cleared',
    'th.insertInsideAnn': 'Anchor is inside an inserted translation; reselect original text',
    'th.insertFail': 'Insert failed',
    // 第一百七十一次：视频侧栏 copy 右侧的导出按钮（按本文件惯例 emoji 写在词条值里）
    'btn.export': '💾 Export',
    'btn.ocr': '📷 OCR',
    'btn.ocrTitle': 'OCR current frame',
    // 第二百三十九次：OCR 链路用户可见提示（vs/ocr.js）——原中文硬编码改 i18n（用户："英文哪来的中文提示？"）；
    //   offscreen 技术性错误消息固定英文，不进本表
    'ocr.failPrefix': 'OCR failed: ',
    'ocr.extUpdated': 'Extension updated. Refresh the page (F5) before using OCR.',
    'ocr.noVideo': 'No video found for OCR',
    'ocr.unknownErr': 'Unknown error',
    'ocr.noText': 'No text recognized',
    'ocr.storedTrack': 'OCR saved to the OCR track (ASR is running — switch tracks to view)',
    // 第二百五十三次：Parser 栏功能提示；第二百五十五次接线——todo* 占位键退役，换解析过程键
    'parser.parsing': 'Parsing…',
    'parser.fetching': 'Fetching page…',
    'parser.bytes': 'bytes',
    'parser.empty': 'No text extracted.',
    'parser.fail': 'Parse failed: ',
    'parser.textFail': 'Cannot parse as text (binary or unknown encoding)',
    'parser.failSeeList': ' failed item(s) — see the list under the file list',
    // 256 次：多链接/多文件/复制导出
    'parser.linksCount': '{n} link(s)',
    'parser.multiFiles': '{n} file(s)',
    'parser.copied': 'Copied to clipboard.',
    'parser.copyFail': 'Copy failed: ',
    // 257/260 次：空态提示 i18n 化、结果框元信息行（字符+字节，替代完成 toast）
    'parser.outputTip': 'Parsed plain text will appear here.',
    // 第561次八轮（用户裁定"移除 EPUB，不再解析文档"）：文档解析整体移除
    'parser.docRemoved': 'Document parsing has been removed (EPUB/PDF/DOCX) — paste text or a link instead.',
    'parser.fileSave': 'Save file',
    'parser.fileDelete': 'Remove from batch',
    'parser.noInput': 'Enter text or a link, or drop/paste a file first',
    'parser.fileAttached': 'File',
    'parser.linkDetected': 'Link detected',
    'parser.chars': 'characters',
    // 第一百七十一次：Chat 对话面板（src/lib/chat.js）
    'chat.title': '💬 VocabRadar Chat',
    'chat.placeholder': 'Ask a follow-up (Enter to send, Shift+Enter for a new line)',
    'chat.send': 'Send',
    'chat.thinking': 'Thinking...',
    'chat.failed': 'Request failed: ',
    'chat.openGuide': 'Open settings to configure the model',
    'chat.noText': 'No text to discuss',
    // 第398次：toast.dlAudioBusy/Ok/Fail 随下载音频管线退役删除
    // 第一百一十次：ASR 进度提示（en 完整；其余语言回退 en）
    'asr.preparing': 'Preparing...',
    'asr.modelDownloading': 'Downloading model',
    'asr.modelReady': 'Model ready',
    // 第398次：prepStages 旧管线孤儿键（dlAudioFile/dlAudioDone/bgDownload/bgInterrupted/
    //   dlRetry/backfillAudio/backfillRecog/segRetry）随 B站/YouTube 下载管线退役删除；
    //   阶段标题改英文直文本（asr-stage.js prepStages：job-queued/job-download/job-transcribe）
    // 第399次：fallbackMode/total/videoEnded/stopCapture/capturing/noAudioSeg/silentSkip/
    //   rtPaused/rtResumed/rtSlowTip（回退路径键）随 captureStream 回退删除
    'asr.gating': 'Syncing subtitles',
    'asr.frontier': 'Frontier',
    'asr.buffer': 'Buffer',
    'asr.allDone': 'Recognition complete',
    'asr.inSync': 'Subtitles fully synced with playback',
    // 第398次：asr.recognizing/segDone（旧 bili-seg 分段进度）随管线退役删除
    'asr.errorLabel': 'Error',
    // 第398次：asr.dlGetInfo/sameOrigin/audioSaved、dl.noTrack/ytFail/unsupportedSite/
    //   metaProbeFail/chunkFail 随扩展内音频下载管线退役删除
    'asr.ctxInvalidated': 'Extension updated — reload this page (F5), then retry ASR',
    // 20261014 用户令：backend 不可用报错走 i18n（原硬编码中文在 asr-client 抛错，不跟语言）
    'asr.backendUnavailable': 'backend not available ({reason}) — please login or start the backend service',
    // 第630次：实时字幕（直播）界面文案——跟随 uiLanguage，禁止硬编码中文
    'liveAsr.title': 'Live captions',
    'liveAsr.preparing': 'Preparing…',
    'liveAsr.capturing': 'Capturing page audio…',
    'liveAsr.audioReady': 'Audio connected',
    'liveAsr.paused': 'Video paused',
    'liveAsr.resumed': 'Resuming recognition',
    'liveAsr.rateChanged': 'Playback speed changed, realigning timeline',
    'liveAsr.seeked': 'Seeked, realigning timeline',
    'liveAsr.ended': 'Video ended',
    'liveAsr.silent': 'Page audio is silent (check whether the tab is muted)',
    'liveAsr.behind': 'Recognition is {sec}s behind, catching up',
    'liveAsr.dropped': 'Falling behind, skipped one audio block',
    'liveAsr.segmentFailed': 'This segment failed: {reason}',
    'liveAsr.newCaption': 'New caption recognized',
    // 第一百一十三次：录制工作流与回退提示——第398次：录制工作流（recordOffer/recBtn/backBtn/
    //   recording/recordingUntilEnd/recSavedForAsr/recStop/longWarn）随录音工作流一并退役
    'btn.settings': 'Settings',
    'btn.close': 'Close (refresh to restore)',
    'btn.sync': 'Sync display',
    'lang.toggleTo': '中文',
    'loading': 'Loading subtitles...',
    'noSubtitle': 'No subtitle data',
    // 20261014 用户令：无字幕提示只留一句 + 引导图标（🎤 同 subtitleTimeoutTip / ASR 按钮），
    //   旧版两条路长文案（ASR 生产 / 登录取云端共享 / yt-dlp 日志指引）删除
    'noSubtitleTip': 'No subtitles found, click 🎤 to generate',
    'subtitleTimeoutTip': 'Subtitle load timeout, click 🎤 to start ASR',
    // 20261017 P4 云端消费：无字幕面板云端获取流（扣分前必经确认；未连接静默）
    'subsCloudFetch': '☁️ Get cloud subs',
    'subsCloudNone': 'No cloud subtitles shared yet',
    'subsCloudConfirm': 'Spend {points} pts to fetch ({kind} · {min} min)?',
    'subsCloudGet': 'Fetch',
    'subsCloudFetching': 'Fetching…',
    'subsCloudVersions': '{count} versions, best picked',
    'subsCloudMine': 'your share',
    'subsCloudPoor': 'Not enough points',
    'subsCloudConnect': 'Connect account first',
    'subsCloudFail': 'Fetch failed, try again',
    // 20261018 P5 多版本切换
    'subsCloudVerUse': 'Use',
    'subsCloudFree': 'free',
    'subsCloudPts': '{n} pts',
    // 20261018 P5 侧栏评价入口
    'btn.vote': 'Rate this subtitle',
    'subsVoteNone': 'Not a cloud-shared subtitle — nothing to rate',
    // 20261018 P5 ASR 前云端探测：付费版确认块的跳过出口
    'subsAsrSkip': 'Skip, transcribe locally',
    'asr.track': 'ASR Track',
    'tool.track': 'Track',
    'tool.none': 'None',
    'asr.start': 'Click to start recognition',
    'asr.stop': 'Stop recognition',
    'asr.listening': 'Listening...',
    'asr.modelLoading': 'Loading ASR model...',
    'learn.tip': 'Scan with WeChat to use the VocabRadar mini-program<br>Learn vocabulary anytime',
  // G3（2026-09-08）：learn 面板按钮行（§6.2）——导入当前侧栏内容为草稿卷轴
  'learn.importDraft': '📚 Import to My Scrolls',
  'learn.importAndOpen': '↗ Import and Open',
  'learn.importOk': 'Draft imported — view it in My Scrolls on the VocabRadar site',
  'learn.importFail': 'Import failed — see console for details',
  'learn.noContent': 'No page text yet — browse and scan a page first',
    // toast
    'toast.copied': 'Copied to clipboard',
    'toast.copyFail': 'Copy failed, please select text manually',
    'toast.noContent': 'Nothing to fill (subtitles not loaded or word list empty)',
    'toast.noTrans': 'No word translations available (translations pending)',
    'toast.danmakuFilled': 'Filled into danmaku box',
    'toast.danmakuFail': 'Danmaku input not found (hover the video to show it)',
    'toast.commentFilled': 'Filled into comment box',
    'toast.commentFail': 'Main comment box not found (scroll to comments and retry)',
    'toast.commentTrimmed': 'Picked {picked}/{total} words by byte-length weight',
    'toast.learnNoCopy': 'Learn panel has nothing to copy',
    'toast.noVideo': 'Video element not found, cannot jump',
    'toast.asrUnavail': 'Real-time ASR unavailable',
    'toast.asrStarted': 'Real-time ASR started (loading model…)',
    'toast.asrStopped': 'Real-time ASR stopped',
    'toast.asrLoading': 'Downloading ASR model {pct}%',
    'toast.asrReady': 'ASR model ready',
    'toast.asrNeedActiveTab': 'Authorization needed: click the VocabRadar icon on the toolbar once (grants tab access), then click ASR again.',
    // popup
    'popup.learnLang': 'Target Language',
    'popup.meaningLang': 'Definition language',
    'popup.minRank': 'Min Rank',
    'popup.sidebar': 'Video Hint',
    'popup.webSidebar': 'Web Hint',
    // web sidebar
    // 第一百七十六次（用户："侧栏顶行左端的图示字符显示不出来，换成小图标"）：
    //   去掉 🦫（Windows 10 旧版 Segoe UI Emoji 无此字形，渲染成豆腐块）；
    //   左端小图标改由 sidebar-topbar.js 的 brandIconSVG() 统一内联，标题只留纯文字。
    'ws.expand': 'Expand VocabRadar',
    // 召唤视频侧栏（2026-08-20 第八十六次补充③）：悬浮球右键 / 顶行按钮手动启动视频侧栏
    'ws.videoSidebar': 'Video Sidebar',
    // 引导页 OCR 侧栏（2026-08-20 第八十七次补充①）：文本侧栏面板标题
    'ws.textSidebar': 'Text Sidebar',
    'ws.noVideoOnPage': 'No video element on this page',
    'ws.collapse': 'Collapse',
    'ws.settings': 'Settings',
    'ws.openGuide': 'Open guide page',
    // 第364次：诊断窗拆分为诊断中心路由窗（openDiagCenter），侧栏菜单入口改名
    'ws.diagCenter': 'Diagnostics Hub',
    // 诊断中心四标签（diag-window.js 路由窗）——第398次：audio 标签随下载音频退役删除
    'diag.tabTiming': 'Inject timing',
    'diag.tabLoad': 'Load timing',
    'diag.tabExtract': 'Main text',
    'diag.tabAi': 'AI context',
    'diag.tabAnn': 'Subtitle notes',
    'ws.resetLayout': 'Reset position & size',
    'ws.close': 'Close (refresh to restore)',
    // 第二百七十次：⋯ 菜单「停用本站」——写当前域全停规则并跳引导页停用栏
    'ws.deactivate': 'Deactivate on this site',
    'ws.langSettings': 'Language Settings',
    'ws.learnLang': 'Target Language',
    'ws.meaningLang': 'Definition language',
    'ws.tabSentences': 'Sentences',
    'ws.tabWords': 'Vocabulary',
    'ws.annotation': 'Annotate',
    'ws.rank': 'Rank',
    'ws.subtitleStyle': 'Sub Style',
    'ws.detail': 'Detail',
    'ws.wordList': 'Word List',
    'ws.scanning': 'Scanning page...',
    'ws.noWords': 'No words yet',
    'ws.avRecognition': 'Audio/Video Recognition',
    'ws.uploadAv': 'Upload',
    'ws.record': 'Record',
    // 第二百五十三次（修复第一百七十八次遗留）：录制来源 radio 改设备名（Microphone/Camera/Screen）——
    //   178 次只改了 guide.html 引用，本表从未补键：ws.recordFrom/recordFromEnd 缺失（EN 硬编码
    //   "from (" 兜底、zh 也显示英文括号），recordAudio/Video/Screen 旧值 Record/Video/Screen
    //   与意图不符。三键全库仅 guide.html 消费（grep 实证），改值无连带。
    'ws.recordFrom': 'from (',
    'ws.recordFromEnd': ')',
    'ws.recordAudio': 'Microphone',
    'ws.recordScreen': 'Screen',
    'ws.recordVideo': 'Camera',
    'ws.recordAudioTitle': 'Record microphone audio (browser ASR)',
    'ws.recordVideoTitle': 'Record camera video with audio (browser ASR)',
    'ws.recordScreenTitle': 'Record screen (with audio, Whisper model)',
    'ws.avStartTip': 'Upload a file, or pick a source (audio/video/screen) and click Record',
    // 反思（2026-08-20 第八十七次修正）：旧指引的 cameraAndMic 设置页通常不列扩展源（用户实测"不存在"）。
//   正确路径：本扩展页地址栏左侧站点信息图标 → 此网站的权限 → 麦克风（扩展源与普通网站同入口）；
//   兜底：edge://extensions → 本扩展详情 → 重置权限；换目录重载换 ID 可 100% 重置。
'ws.micDenied': 'Microphone access denied (extension page). To reset:\n1. On this page click the icon left of the address bar → "Permissions for this site" → Microphone → Ask (or Reset permissions) → reload\n2. Or: edge://extensions → this extension → Details → "Reset permissions"\n3. Or: Windows Settings → Privacy → Microphone → allow apps.\nNote: reloading/reinstalling from the SAME folder keeps the permission; reloading from a DIFFERENT folder (new extension ID) resets it',
    'ws.micDeniedTitle': 'Microphone access denied',
    'ws.micRetry': 'Retry',
    'ws.asrEmptyDone': 'Recognition done: no speech detected',
    'ws.asrResultTip': 'Recognized sentences will appear here.',
    'ws.ocrResultTip': 'Recognized text will appear here.',
    'ws.browserAsrNotSupported': 'Browser speech recognition not supported, falling back to Whisper model',
    'ws.browserAsrListening': 'Browser ASR listening...',
    'ws.browserAsrError': 'Browser ASR error:',
    'ws.browserAsrNoSpeech': 'No speech detected',
    'ws.asrBtnTitle': 'Please upload a video or audio file first',
    'ws.recognize': 'Recognize',
    'ws.stop': 'Stop',
    'ws.ocrRecognition': 'Image Recognition',
    'ws.uploadImg': 'Upload',
    'ws.capturePhoto': 'Camera',
    'ws.uploadImgTitle': 'Upload image file',
    'ws.capturePhotoTitle': 'Take photo from camera',
    'ws.ocrStartTip': 'Click Upload / Camera to start',
    'ws.ocrBtnTitle': 'Please upload an image first',
    'ws.preparing': 'Preparing...',
    'ws.recognizing': 'Recognizing',
    'ws.recognizeDone': 'Done',
    'ws.error': 'Error',
    // 反思（2026-08-14 第五十八次）：noDef 原为空串，导致侧栏句子/词汇面板翻译失败时
    //   注释位置空白，用户反馈"侧栏句子无注释"。改为非空占位。
    // 第一百八十五次：用户裁定"不允许释义说 No definition yet，不可用文字混淆释义"
    //   → 占位改为纯符号破折号，既不空白（保留占位可见性）又不冒充释义文字。
    'ws.decoding': 'Decoding file...',
    'ws.copy': 'Copy',
    'ws.copied': 'Copied',
    'ws.noContent': 'No content to copy',
    'ws.copyFail': 'Copy failed',
    // 第一百七十一次：导出为文件（copy 右侧）
    'ws.exportFile': 'Export',
    'ws.exported': 'Exported',
    'ws.exportFail': 'Export failed: ',
    'ws.translating': 'Translating...',
    // 反思（2026-08-12）：用户反馈"词汇中没有释义"。
    //   翻译失败时词汇面板为空，无任何提示。新增"暂无释义"占位文案。
    // 反思（2026-08-14 第五十八次）：noDef 原为空串，导致侧栏句子/词汇面板翻译失败时
    //   注释位置空白，用户反馈"侧栏句子无注释"。改为非空占位。
    // 第一百八十五次：同上——重复键的后者才生效，两处都须改为纯符号。
    'ws.unsupportedFileType': 'Unsupported file type (please upload video/audio/image)',
    'ws.recognizeAvTitle': 'Recognize uploaded audio/video',
    'ws.recognizeImgTitle': 'Recognize uploaded image',
    'ws.asrOnlyAv': 'ASR only supports video/audio files',
    'ws.ocrOnlyImage': 'OCR only supports image files',
    'ws.extUpdated': 'Extension updated, please refresh the page',
    'ws.asrModelFail': 'ASR model load failed, please check network and retry',
    'ws.asrStartFail': 'ASR start failed: ',
    'ws.noResponse': 'no response',
    'ws.asrFail': 'ASR failed: ',
    // ASR 状态阶段名（翻译 offscreen pushStatus 发送的中文阶段名）
    // 反思（2026-08-08）：用户反馈「菜单依旧中英文夹杂」。
    //   offscreen 的 pushStatus 发送中文阶段名（如 'model加载'），
    //   界面语言为英文时直接显示中文，造成中英文夹杂。
    //   修正：web-sidebar 收到 ASR_STATUS 后翻译阶段名。
    'ws.stageModelLoading': 'Loading ASR model...',
    'ws.stageRecognizingSeg': 'Recognizing segment...',
    'ws.stageWhisperNotReady': 'ASR model not ready, skipping',
    'ws.stageRecognizeResult': 'Recognition result',
    'ws.stageCorrectedEmpty': 'No valid text after correction',
    'ws.stageWhisperFail': 'ASR failed',
    'ws.stageStart': 'ASR starting',
    'ws.stageModelRetry': 'Model retrying...',
    'ws.modelDownloading': 'Downloading model {pct}%',
    'ws.modelReady': 'ASR model ready',
    'ws.recordingInProgress': 'Recording in progress, please stop first',
    'ws.asrInProgress': 'ASR in progress, please stop first',
    'ws.noGetUserMedia': 'getUserMedia not available (possibly HTTP page)',
    'ws.recordStartFail': 'Recording start failed: ',
    'ws.noGetDisplayMedia': 'getDisplayMedia not supported by this browser',
    'ws.noAudioTrack': 'No audio track, please enable "Share audio"',
    'ws.screenStartFail': 'Screen recording start failed: ',
    'ws.screenRecording': 'Screen recording...',
    'ws.audioRecording': '🎙 Recording audio...',
    'ws.videoRecording': '📹 Recording video...',
    'ws.recordingInProgressShort': 'Recording in progress',
    'ws.recording': 'Recording',
    'ws.realtimeRecognition': 'Real-time recognition',
    'ws.recordingStopped': 'Recording stopped',
    'ws.total': 'total',
    'ws.cameraDenied': 'Camera not authorized',
    'ws.cameraNotFound': 'No camera found. Please connect a camera device.',
    // 反思（2026-08-20 第八十五次）：录音失败精确分类——无设备(NotFound) / 占用或系统隐私关闭(NotReadable)
    'ws.micNotFound': 'No microphone found. Please connect a microphone device.',
    'ws.micInUse': 'Microphone is in use or blocked by system privacy settings. Please check Windows Settings → Privacy → Microphone.',
    'ws.micPermissionPrompt': 'Clicking Record requests microphone access; please allow it in the browser prompt.',
    // 反思（2026-08-12 第四十一次）：右键查询面板/悬浮提示界面文本 i18n
    // 第一百八十五次：不可用文字混淆释义 → 空释义用纯符号占位
    // 字幕样式预设名称（3属性×3值=9种 + 无）
    'ws.cameraInUse': 'Camera is in use by another application. Please close it and retry.',
    'ws.cameraStartFail': 'Camera start failed: ',
    'ws.captureRecognize': 'Capture & Recognize',
    'ws.cameraNotReady': 'Camera not ready',
    'ws.photo': 'Photo',
    'ws.cancel': 'Cancel',
    'ws.ocrRunning': 'OCR is running',
    'ws.imgNotLoaded': 'Image not loaded yet',
    'ws.ocrFail': 'OCR failed: ',
    'ws.ocrNoText': 'No text recognized',
    'ws.ocrDone': 'Recognized: ',
    'ws.ocrLines': 'lines',
    // 反思（2026-08-12 第四十一次）：右键查询面板/悬浮提示界面文本 i18n
    'th.definition': 'Definition',
    'th.tags': 'Tags',
    // 第561次（用户："单词条目增加相关词汇"）：卡片分节字段名
    'th.relatedWords': 'Related words',
    'th.querying': 'Querying...',
    // 第一百八十五次：重复键后者生效，同步改为纯符号
    'th.notWord': 'Common word',
    'th.outside': 'Outside',
    'th.stage': 'Level {n}',
    // 330次（需求3）：查询卡 🏁/✓ 标记按钮 title
    'th.markFresh': 'Mark as new word (My Words)',
    'th.markKnown': 'Mark as known word (My Words)',
    'th.brand': 'VocabRadar',
    // 字幕样式预设名称（3属性×3值=9种 + 无）
    'ws.subNone': 'None',
    'ws.subBottomWhiteSans': 'Bottom / White / Sans',
    'ws.subBottomYellowSerif': 'Bottom / Yellow / Serif',
    'ws.subBottomCyanMono': 'Bottom / Cyan / Mono',
    'ws.subBottomWhiteSerif': 'Bottom / White / Serif',
    'ws.subBottomYellowMono': 'Bottom / Yellow / Mono',
    'ws.subTopWhiteSerif': 'Top / White / Serif',
    'ws.subTopYellowMono': 'Top / Yellow / Mono',
    'ws.subTopCyanSans': 'Top / Cyan / Sans',
    'ws.subCenterWhiteMono': 'Center / White / Mono',
    'ws.subCenterYellowSans': 'Center / Yellow / Sans',
    'ws.subCenterCyanSerif': 'Center / Cyan / Serif',
    // （第二百二十五次：死词条 popup.subtitleOverlay 已删——键与控件均已移除）
    'popup.textHint': 'Text Hints (site-wide word highlight + hover definition + right-click translate)',
    'tool.subtitleStyle': 'Sub Style',
    'tool.overlayToggle': 'Overlay Subs',
    // 第514次：叠加字幕双语开关（目标语言在上，释义语言在下；开启时不渲染注释）
    'tool.bilingual': 'Bilingual',
    'popup.hintFirst': 'Word',
    'popup.hintLater': 'Repeated words',
    'popup.hintSideAnnotation': 'Side hint',
    'popup.hintAnnotation': 'Annotation',
    'popup.hintSample': 'Sample',
    'popup.bgColor': 'Background',
    'popup.fgColor': 'Text',
    'popup.annotate': 'Annotate Out-of-Vocabulary Words',
    'popup.annotateStatus.off': 'Off',
    'popup.annotateStatus.unsupported': 'Unsupported (Chrome 138+ required)',
    'popup.annotateStatus.detectFail': 'Detection failed',
    'popup.annotateStatus.ready': 'Model ready',
    'popup.annotateStatus.downloadable': 'Model ready to download',
    'popup.annotateStatus.downloading': 'Downloading model…',
    'popup.annotateStatus.unavailable': 'Unavailable',
    'popup.annotateStatus.loading': 'Loading model…',
    'popup.annotateStatus.loaded': 'Ready',
    'popup.annotateStatus.loadFail': 'Load failed',
    'popup.asrMirror': 'ASR Model Mirror (optional)',
    'popup.asrMirrorHint': 'Leave empty for default (huggingface.co). Use https://hf-mirror.com in China.',
    'popup.asrModelSize': 'ASR Model Size',
    'popup.asrModelSizeHint': 'Larger models are more accurate but slower to download and run. Change requires restarting ASR.',
    'popup.asrSegmentSec': 'ASR Segment Length (seconds)',
    'popup.asrSegmentSecHint': 'Length of each audio segment sent to Whisper. Smaller = lower latency but choppier; larger = more context but slower. 1-30s.',
    'lang.ui': 'UI Language',
    'title': 'VocabRadar',
    'lang.en-zh': 'English → 中文',
    // 2026-10-27 用户"除了点赞，asr ocr都带上字"：底栏 ASR/OCR 带短标签（title 给完整说明）
    'asr.realtime': '🎤 ASR',
    'asr.realtimeTitle': 'ASR (Live)',
    'ws.title': 'VocabRadar',
    'ws.uploadAvTitle': '上传视频/音频文件',
    'ws.modelError': '模型错误',
    'ws.segments': '段',
    'ws.noDef': '—',
    'th.noDef': '—',
    // 20261014 用户令"给用户看的一并走 i18n"：用户可见硬编码中文清查新增键。
    //   vc / ws / ocr / asr / parser / popup / guide 各上屏点，以及 sw（后台）错误：
    //   只有"引导类"（可操作的配置提示）走 i18n，纯技术类按第二百三十九次裁定改英文硬编码。
    'vc.renderFail': 'Subtitle render failed: ',
    'vc.startFail': 'Start failed: ',
    'ws.diagOpenFail': 'Failed to open diagnostics: ',
    'asr.jobFailed': 'backend job failed: ',
    'asr.resubmitFailed': 'backend job lost, resubmit failed: ',
    'asr.llmFail': 'LLM transcription failed',
    'asr.noEngine': 'No transcription engine available — configure a transcription model below (local backend / official / API), or use a browser with speech recognition',
    'popup.refreshToApply': '💡 Refresh the page to apply',
    'popup.timeout': '{label} timed out ({ms}ms)',
    'guide.title': 'VocabRadar · Guide',
    'sw.noApiKey': 'API key not configured',
    'sw.ocrNotConnected': 'Connect your vocabradar.com account first — the official backend authenticates via site login (guide page → Account)',
    'sw.ocrBackendDown': 'Local backend not running ({reason}) — start the backend, or switch the OCR model source to Official in the guide page',
    'sw.noBaseUrl': 'Base URL not configured',
    'sw.noModel': 'Model name not configured',
    'sw.anthropicNoAsr': 'Anthropic has no audio transcription endpoint — use an OpenAI-compatible source',
    'sw.transcribeTimeout': 'Online transcription timed out (90s): the network is too slow or the endpoint is not responding — retry later or check the backend address',
  };
