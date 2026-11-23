// fullscreen.js class版本，对齐CameraManager编码风格
class FullscreenManager {
    constructor() {
        this.exitCount = 0;
        this.isFullscreen = false;
        this.enabled = false;
        this.hasInitialized = false;
        this.isMonitoringEnabled = false;

        this.overlayEl = null;
        this._fullscreenChangeHandler = null;

        // 新增上下文与上报控制
        this.paperId = null;
        this.uid = null;
        this.qid = null;
        this.lastReportTime = 0;
        this.reportCooldown = 3000;
    }

    updateQid(qid) {
        this.qid = qid;
    }

    reportExitFullscreen() {
        const now = Date.now();
        if (now - this.lastReportTime < this.reportCooldown) return;
        this.lastReportTime = now;
        const data = {
            type: 1,
            qid: this.qid || 0
        };

        fetch('/index/exam/exitPaper', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        }).catch(err => {
            console.warn('[FullscreenManager] 上报退出全屏失败', err);
        });
    }

    showOverlay() {
        this.overlayEl = document.getElementById('fullscreenOverlay');
        if (!this.overlayEl) {
            console.error("[FullscreenManager] #fullscreenOverlay DOM节点不存在！");
            return;
        }
        Object.assign(this.overlayEl.style, {
            display: 'flex',
            background: '#ffffff',
            position: 'fixed',
            top: '0px',
            left: '0px',
            width: '100%',
            height: '100%',
            zIndex: '999999',
            justifyContent: 'center',
            alignItems: 'center',
            flexDirection: 'column'
        });
        this.overlayEl.innerHTML = `
                <div class="overlay-content" style="text-align:center; color:#333; padding:20px;">
                    <p style="font-size:18px; color:#666; margin-bottom:40px;">
                        为保证考试公平性，请点击下方按钮重新全屏
                    </p>
                    <button class="overlay-btn" id="reEnterBtn" style="
                        padding: 16px 60px;
                        font-size: 20px;
                        background: #1e9fff;
                        color: #ffffff;
                        border: none;
                        border-radius: 8px;
                        cursor: pointer;
                        box-shadow: 0 4px 12px rgba(30,159,255,0.4);
                    ">
                        <i class="layui-icon layui-icon-screen-full"></i> 立即进入全屏模式
                    </button>
                </div>
        `;

        const btn = document.getElementById('reEnterBtn');
        if (btn) {
            const newBtn = btn.cloneNode(true);
            btn.parentNode.replaceChild(newBtn, btn);
            newBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                console.log('[FullscreenManager] 按钮被点击');
                if (!this.enabled) {
                    this.hideOverlay();
                    return;
                }
                this.enterFullscreen()
                    .then(() => {
                        this.hideOverlay();
                        layer.msg('已进入全屏模式', { icon: 6, time: 1500 });
                    })
                    .catch((err) => {
                        console.warn('全屏请求失败', err);
                        layer.msg('无法自动进入全屏，请手动按 F11 键进入全屏模式', { icon: 5, time: 5000 });
                        this.showOverlay();
                    });
            });
        }
        console.log('[FullscreenManager] 遮罩已显示');
    }

    hideOverlay() {
        this.overlayEl = document.getElementById('fullscreenOverlay');
        if (this.overlayEl) {
            this.overlayEl.style.display = 'none';
            this.overlayEl.innerHTML = '';
        }
        console.log('[FullscreenManager] 遮罩已隐藏');
    }

    enterFullscreen() {
        const elem = document.documentElement;
        const requestMethod = elem.requestFullscreen ||
            elem.mozRequestFullScreen ||
            elem.webkitRequestFullscreen ||
            elem.msRequestFullscreen;
        if (!requestMethod) {
            return Promise.reject('浏览器不支持全屏API');
        }
        try {
            const ret = requestMethod.call(elem);
            if (ret instanceof Promise) {
                return ret;
            } else {
                return new Promise((resolve, reject) => {
                    const onCh = () => {
                        if (this.isFullscreenActive()) {
                            resolve();
                        } else {
                            reject(new Error("全屏调用无返回"));
                        }
                        document.removeEventListener('fullscreenchange', onCh);
                    };
                    document.addEventListener('fullscreenchange', onCh);
                });
            }
        } catch (err) {
            return Promise.reject(err);
        }
    }

    exitFullscreen() {
        const exitMethod = document.exitFullscreen ||
            document.mozCancelFullScreen ||
            document.webkitExitFullscreen ||
            document.msExitFullscreen;
        if (exitMethod) exitMethod.call(document);
    }

    isFullscreenActive() {
        return !!(
            document.fullscreenElement ||
            document.mozFullScreenElement ||
            document.webkitFullscreenElement ||
            document.msFullscreenElement
        );
    }

    bindFullscreenChange() {
        if (this.hasInitialized) return;
        this.hasInitialized = true;

        this._fullscreenChangeHandler = () => {
            const nowFull = this.isFullscreenActive();
            if (this.isFullscreen && !nowFull) {
                if (this.enabled) {
                    this.exitCount++;
                    // ---- 新增：上报退出全屏 ----
                    this.reportExitFullscreen();
                    this.showOverlay();
                    layer.open({
                        title: '考试警告',
                        content: `退出全屏模式将视为作弊行为！\n你已退出全屏，超过5次将直接交卷，请谨慎操作！`,
                        icon: 7,
                        btn: ['知道了'],
                        yes: function (layero) {
                            layer.close(layero);
                        },
                        success: function (layero) {
                            $(layero).find('.layui-layer-content').css({
                                color: '#e53935',
                                fontSize: '16px',
                                whiteSpace: 'pre‑wrap'
                            });
                        }
                    });
                }
            } else if (!this.isFullscreen && nowFull) {
                this.hideOverlay();
            }
            this.isFullscreen = nowFull;
        };

        const eventNames = [
            'fullscreenchange',
            'mozfullscreenchange',
            'webkitfullscreenchange',
            'msfullscreenchange'
        ];
        eventNames.forEach(evt => {
            document.addEventListener(evt, this._fullscreenChangeHandler);
        });

        this.isFullscreen = this.isFullscreenActive();
        this.hideOverlay();
    }

    setMonitoringEnabled(state) {
        this.isMonitoringEnabled = state;
        if (!state) {
            this.enabled = false;
            this.hideOverlay();
            if (this.isFullscreenActive()) this.exitFullscreen();
        }
    }

    setEnabled(state) {
        if (!this.isMonitoringEnabled) {
            this.enabled = false;
            this.hideOverlay();
            if (this.isFullscreenActive()) this.exitFullscreen();
            return;
        }
        if (state === this.enabled) {
            console.log('[FullscreenManager] setEnabled 状态相同，跳过');
            return;
        }
        this.enabled = state;
        console.log('[FullscreenManager] setEnabled 设置 enabled =', this.enabled);
        if (this.enabled) {
            if (!this.isFullscreenActive()) {
                this.showOverlay();
            } else {
                this.hideOverlay();
            }
        } else {
            this.hideOverlay();
            if (this.isFullscreenActive()) this.exitFullscreen();
        }
    }

    enable() {
        console.log('[FullscreenManager] enable() 被调用');
        this.enabled = true;
        if (!this.isFullscreenActive()) {
            this.showOverlay();
        } else {
            this.hideOverlay();
        }
    }

    disable() {
        console.log('[FullscreenManager] disable() 被调用');
        this.enabled = false;
        this.hideOverlay();
        if (this.isFullscreenActive()) this.exitFullscreen();
    }

    init() {
        this.bindFullscreenChange();
        this.hideOverlay();
        document.addEventListener('keydown', (e) => {
            if (!this.enabled) return;
            if (e.keyCode === 27) {
                e.preventDefault();
                layer.msg('禁止退出全屏模式', { icon: 5, time: 2000 });
            }
        });
        console.log('[FullscreenManager] 初始化完成');
    }

    getExitCount() {
        return this.exitCount;
    }

    resetExitCount() {
        this.exitCount = 0;
    }

    isEnabled() {
        return this.enabled;
    }

    isMonitoringEnabledState() {
        return this.isMonitoringEnabled;
    }

    cleanup() {
        if (this._fullscreenChangeHandler) {
            const eventNames = [
                'fullscreenchange',
                'mozfullscreenchange',
                'webkitfullscreenchange',
                'msfullscreenchange'
            ];
            eventNames.forEach(evt => {
                document.removeEventListener(evt, this._fullscreenChangeHandler);
            });
        }
        this.disable();
        this.exitCount = 0;
        this.hasInitialized = false;
    }
}

if (typeof window !== 'undefined') {
    window.FullscreenManager = FullscreenManager;
}