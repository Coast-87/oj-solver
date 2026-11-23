window.MonitoringOrchestrator = {
    camera: null,
    screen: null,
    qrcode: null,
    fullscreenMgr: null,
    pageLeaveTracker: null,
    paperId: null,
    uid: null,
    currentQid: null,
    initialized: false,
    fullscreenGlobalEnabled: false,

    async init(paperData) {
        if (this.initialized) {
            console.warn('[MonitoringOrchestrator] 已初始化，跳过重复初始化');
            return;
        }

        const { id, uid, is_carema, carema_type, is_screenrecording, is_screenshot, is_jump } = paperData;
        this.paperId = id;
        this.uid = uid;
        this.fullscreenGlobalEnabled = (is_screenshot === 1);

        // ========== 实例化全屏管理器 ==========
        if (window.FullscreenManager) {
            this.fullscreenMgr = new window.FullscreenManager();
            this.fullscreenMgr.init();
            this.fullscreenMgr.setMonitoringEnabled(this.fullscreenGlobalEnabled);
        }

        // ========== 实例化切屏监控 ==========
        if (window.PageLeaveTracker) {
            this.pageLeaveTracker = new window.PageLeaveTracker();
            this.pageLeaveTracker.init();
            const pageLeaveEnabled = (is_jump === 1 && this.fullscreenGlobalEnabled);
            this.pageLeaveTracker.setMonitoringEnabled(pageLeaveEnabled);
        }

        console.log('[MonitoringOrchestrator] 全屏全局开关:', this.fullscreenGlobalEnabled);
        console.log('[MonitoringOrchestrator] 切屏监控总开关:', (is_jump === 1 && this.fullscreenGlobalEnabled));
        console.log('[MonitoringOrchestrator] 摄像头:', is_carema === 1, '屏幕录制:', is_screenrecording === 1, '二维码:', is_carema === 1 && carema_type === 2);

        const gap = 10;
        let currentTop = 20;
        const left = 20;

        if (is_carema === 1 && window.CameraManager) {
            this.camera = new CameraManager();
            this.camera.init();
            this.camera.setPosition(left, currentTop);
            await this._waitForCameraReady();
            const camHeight = this.camera.container?.offsetHeight || 150;
            currentTop += camHeight + gap;
        }

        if (is_screenrecording === 1 && window.ScreenRecorderManager) {
            this.screen = new ScreenRecorderManager();
            await this.screen.init(left, currentTop);
            const screenHeight = this.screen.container?.offsetHeight || 150;
            currentTop += screenHeight + gap;
        }

        if (is_carema === 1 && carema_type === 2 && window.QRCodeManager) {
            this.qrcode = new QRCodeManager();
            this.qrcode.init(left, currentTop);
            const qrText = `https://oj.52jingsai.com/exam_jts_program/invigilate.html?id=${id}&uid=${uid}`;
            this.qrcode.generate(qrText);
        }

        this.initialized = true;
        console.log('[MonitoringOrchestrator] 初始化完成');
    },

    _waitForCameraReady(timeout = 5000) {
        return new Promise((resolve) => {
            if (!this.camera) return resolve(false);
            const startTime = Date.now();
            const check = () => {
                if (this.camera.isCameraActive && this.camera.isCameraActive()) {
                    resolve(true);
                } else if (Date.now() - startTime > timeout) {
                    resolve(false);
                } else {
                    setTimeout(check, 200);
                }
            };
            check();
        });
    },

    updateCurrentQuestionId(qid) {
        this.currentQid = qid;
        if (this.camera) this.camera.updateQid(qid);
        if (this.screen) this.screen.updateQid(qid);
        if (this.fullscreenMgr) {
            this.fullscreenMgr.updateQid(qid);
        }
        if (this.pageLeaveTracker) {
            this.pageLeaveTracker.updateQid(qid);
        }
    },

    handleQuestionTypeChange(questionType) {
        const needsFullscreen = [1, 2, 3, 5].includes(questionType);
        const finalEnable = this.fullscreenGlobalEnabled && needsFullscreen;

        setTimeout(() => {
            if (finalEnable) {
                if (this.fullscreenMgr) {
                    this.fullscreenMgr.enable();
                }
                // 切屏监控：调用 enable()，但内部会检查 isMonitoringEnabled
                if (this.pageLeaveTracker) this.pageLeaveTracker.enable();
            } else {
                if (this.fullscreenMgr) {
                    this.fullscreenMgr.disable();
                }
                if (this.pageLeaveTracker) this.pageLeaveTracker.disable();
            }
        }, 0);
    },

    checkCameraStatus() {
        if (!this.camera) return true;
        if (!this.camera.isCameraActive()) {
            this.camera.showCameraWarning();
            return false;
        }
        return true;
    },

    checkScreenStatus() {
        if (!this.screen) return true;
        if (!this.screen.isActive()) {
            this.screen.showScreenWarning();
            return false;
        }
        return true;
    },

    destroyAll() {
        if (this.camera) {
            this.camera.cleanup();
            this.camera = null;
        }
        if (this.screen) {
            this.screen.destroy();
            this.screen = null;
        }
        if (this.qrcode) {
            this.qrcode.destroy();
            this.qrcode = null;
        }
        if (this.fullscreenMgr) {
            this.fullscreenMgr.cleanup();
            this.fullscreenMgr = null;
        }
        if (this.pageLeaveTracker) {
            this.pageLeaveTracker.cleanup();
            this.pageLeaveTracker = null;
        }
        this.initialized = false;
        console.log('[MonitoringOrchestrator] 已销毁所有监控');
    }
};