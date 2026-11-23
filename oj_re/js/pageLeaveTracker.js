class PageLeaveTracker {
    constructor() {
        this.leaveCount = 0;
        this.blurTimer = null;
        this.lastWarningTime = 0;
        this.COOL_DOWN_MS = 2000;
        this.BLUR_DELAY_MS = 500;
        this.enabled = false;
        this.isMonitoringEnabled = false;
        this.qid = null;

        // 上报防抖
        this.lastReportTime = 0;
        this.reportCooldown = 3000;

        // ===== 新增：暂停警告标志 =====
        this._pauseWarnings = false;

        // 绑定事件处理函数，便于移除
        this._boundVisibilityChange = this._handleVisibilityChange.bind(this);
        this._boundBlur = this._handleBlur.bind(this);
        this._boundFocus = this._handleFocus.bind(this);

        this._initialized = false;
    }

    updateQid(qid) {
        this.qid = qid;
    }

    // ===== 新增：暂停警告 =====
    pauseWarnings() {
        this._pauseWarnings = true;
    }

    // ===== 新增：恢复警告 =====
    resumeWarnings() {
        this._pauseWarnings = false;
    }

    // ----- 上报离开页面 -----
    reportLeavePage() {
        const now = Date.now();
        if (now - this.lastReportTime < this.reportCooldown) return;
        this.lastReportTime = now;

        const data = {
            type: 2,
            qid: this.qid || 0
        };
        fetch('/index/exam/exitPaper', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        }).catch(err => {
            console.warn('[PageLeaveTracker] 上报离开页面失败', err);
        });
    }

    // ----- 内部事件处理 -----
    _showWarning(msg) {
        if (!this.enabled) return;
        const now = Date.now();
        if (now - this.lastWarningTime < this.COOL_DOWN_MS) return;
        this.lastWarningTime = now;
        layer.msg(msg || '请不要离开考试页面，多次离开可能会强制交卷并扣除对应分数！', {
            icon: 2,
            time: 6000,
            btn: ['我知道了']
        });
    }

    _handleVisibilityChange() {
        if (!this.enabled) return;
        // ===== 暂停状态下不处理 =====
        if (this._pauseWarnings) return;

        if (document.hidden) {
            this.leaveCount++;
            this._showWarning();
            this.reportLeavePage();
        }
    }

    _handleBlur() {
        if (!this.enabled) return;
        // ===== 暂停状态下不处理 =====
        if (this._pauseWarnings) return;

        if (this.blurTimer) clearTimeout(this.blurTimer);
        this.blurTimer = setTimeout(() => {
            if (!document.hasFocus() && !document.hidden) {
                this.leaveCount++;
                this._showWarning('检测到您离开了考试窗口，请尽快返回！');
                this.reportLeavePage();
            }
            this.blurTimer = null;
        }, this.BLUR_DELAY_MS);
    }

    _handleFocus() {
        if (!this.enabled) return;
        if (this.blurTimer) {
            clearTimeout(this.blurTimer);
            this.blurTimer = null;
        }
    }

    setMonitoringEnabled(state) {
        this.isMonitoringEnabled = state;
        if (!state) {
            this.enabled = false;
        }
    }

    setEnabled(state) {
        if (!this.isMonitoringEnabled) {
            this.enabled = false;
            return;
        }
        this.enabled = state;
    }

    enable() {
        if (!this.isMonitoringEnabled) return;
        this.enabled = true;
    }

    disable() {
        this.enabled = false;
    }

    // ----- 初始化与清理 -----
    init() {
        if (this._initialized) return;
        document.addEventListener('visibilitychange', this._boundVisibilityChange);
        window.addEventListener('blur', this._boundBlur);
        window.addEventListener('focus', this._boundFocus);
        this._initialized = true;
    }

    cleanup() {
        document.removeEventListener('visibilitychange', this._boundVisibilityChange);
        window.removeEventListener('blur', this._boundBlur);
        window.removeEventListener('focus', this._boundFocus);
        this.disable();
        this.leaveCount = 0;
        this.lastReportTime = 0;
        this._initialized = false;
        // 重置暂停标志
        this._pauseWarnings = false;
    }

    getLeaveCount() {
        return this.leaveCount;
    }

    resetCount() {
        this.leaveCount = 0;
    }

    isEnabled() {
        return this.enabled;
    }

    isMonitoringEnabledState() {
        return this.isMonitoringEnabled;
    }
}

// 暴露类
if (typeof window !== 'undefined') {
    window.PageLeaveTracker = PageLeaveTracker;
}