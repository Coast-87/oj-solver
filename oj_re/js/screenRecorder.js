class ScreenRecorderManager {
    constructor() {
        this.container = null;
        this.videoPreview = null;
        this.mediaStream = null;
        this.recorder = null;
        this.chunks = [];
        this.isRecording = false;
        this.timerId = null;
        this.isDragging = false;
        this.dragStart = { x: 0, y: 0 };
        this.statusLabel = null;
        this.currentQid = null;
        this.STORAGE_KEY = 'screen_last_recording';
        this.STORAGE_NEXT_KEY = 'screen_next_upload';
        this.screenModal = document.getElementById('screenModal');
        this.screenSuccessModal = document.getElementById('screenSuccessModal');
        this._bindModalEvents();
        this.isMobile = window.innerWidth <= 768;
        this.windowWidth = this.isMobile ? 120 : 200;
        this.windowHeight = this.isMobile ? 90 : 150;
    }

    _bindModalEvents() {
        document.querySelectorAll('#screenModal .close-modal, #screenSuccessModal .close-modal').forEach(btn => {
            btn.addEventListener('click', () => { this.hideModal(); });
        });
        document.getElementById('restartScreenBtnModal')?.addEventListener('click', () => {
            this.restartScreenShare();
        });
    }

    showModal(type = 'warning') {
        if (type === 'warning' && this.screenModal) this.screenModal.style.display = 'flex';
        else if (type === 'success' && this.screenSuccessModal) this.screenSuccessModal.style.display = 'flex';
    }

    hideModal() {
        if (this.screenModal) this.screenModal.style.display = 'none';
        if (this.screenSuccessModal) this.screenSuccessModal.style.display = 'none';
    }

    showScreenWarning() { this.showModal('warning'); }
    showScreenSuccess() { this.showModal('success'); }

    async init(left, top) {
        this._createContainer(left, top);
        await this._requestScreenStream();
        if (this.mediaStream) {
            this._startSchedulerFromStoredTime();
        } else {
            setTimeout(() => this._startSchedulerFromStoredTime(), 30000);
        }
    }

    _createContainer(left, top) {
        this.container = document.createElement('div');
        this.container.id = 'screen-recorder-container';
        Object.assign(this.container.style, {
            position: 'fixed',
            width: `${this.windowWidth}px`,
            height: `${this.windowHeight}px`,
            left: left + 'px',
            top: top + 'px',
            borderRadius: '8px',
            boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
            overflow: 'hidden',
            zIndex: 9999,
            cursor: 'move',
            backgroundColor: '#000',
            border: '1px solid #2196f3'
        });

        this.videoPreview = document.createElement('video');
        this.videoPreview.setAttribute('playsinline', true);
        this.videoPreview.style.width = '100%';
        this.videoPreview.style.height = '100%';
        this.videoPreview.style.objectFit = 'cover';
        this.videoPreview.autoplay = true;

        this.statusLabel = document.createElement('div');
        Object.assign(this.statusLabel.style, {
            position: 'absolute',
            bottom: '4px',
            right: '4px',
            background: 'rgba(0,0,0,0.6)',
            color: '#fff',
            fontSize: '10px',
            padding: '2px 6px',
            borderRadius: '4px',
            pointerEvents: 'none'
        });
        this.statusLabel.textContent = '屏幕监控中';
        this.container.appendChild(this.videoPreview);
        this.container.appendChild(this.statusLabel);
        document.body.appendChild(this.container);

        this.container.addEventListener('mousedown', this._startDrag.bind(this));
        this.container.addEventListener('touchstart', this._startDragTouch.bind(this));
        document.addEventListener('mousemove', this._onDrag.bind(this));
        document.addEventListener('touchmove', this._onDragTouch.bind(this));
        document.addEventListener('mouseup', this._stopDrag.bind(this));
        document.addEventListener('touchend', this._stopDrag.bind(this));
    }

    // ===== 修改：在调用 getDisplayMedia 前后暂停/恢复切屏警告 =====
    async _requestScreenStream() {
        // 获取 PageLeaveTracker 实例
        const tracker = window.MonitoringOrchestrator?.pageLeaveTracker;

        // ----- 开始授权，暂停警告 -----
        if (tracker && tracker.pauseWarnings) {
            tracker.pauseWarnings();
        }

        try {
            const stream = await navigator.mediaDevices.getDisplayMedia({
                video: { cursor: "always", displaySurface: "monitor" },
                audio: false
            });
            if (this.mediaStream) this.mediaStream.getTracks().forEach(t => t.stop());
            this.mediaStream = stream;
            this.videoPreview.srcObject = stream;
            const track = stream.getVideoTracks()[0];
            if (track) {
                track.onended = () => {
                    this.showScreenWarning();
                    setTimeout(() => {
                        this._requestScreenStream().then(() => {
                            if (this.isActive()) this._scheduleNextUpload();
                        });
                    }, 3000);
                };
            }
            this.hideModal();

            // ----- 授权成功，恢复警告 -----
            if (tracker && tracker.resumeWarnings) {
                tracker.resumeWarnings();
            }
            return true;
        } catch (err) {
            // ----- 授权失败或用户取消，也要恢复警告 -----
            if (tracker && tracker.resumeWarnings) {
                tracker.resumeWarnings();
            }
            console.error('屏幕共享获取失败:', err);
            this.showScreenWarning();
            return false;
        }
    }

    async restartScreenShare() {
        this.hideModal();
        const success = await this._requestScreenStream();
        if (success && this.isActive()) {
            this.showScreenSuccess();
            if (this.timerId) clearTimeout(this.timerId);
            this._startSchedulerFromStoredTime();
        } else {
            setTimeout(() => this._startSchedulerFromStoredTime(), 30000);
        }
    }

    _startSchedulerFromStoredTime() {
        if (this.timerId) clearTimeout(this.timerId);
        const storedNext = localStorage.getItem(this.STORAGE_NEXT_KEY);
        const now = Date.now();
        if (storedNext && !isNaN(parseInt(storedNext))) {
            const nextTimestamp = parseInt(storedNext);
            let delay = nextTimestamp - now;
            if (delay <= 0) {
                this._recordOnce();
                return;
            } else {
                this.timerId = setTimeout(() => this._recordOnce(), delay);
                return;
            }
        }
        this._scheduleNextUpload();
    }

    _scheduleNextUpload() {
        if (this.timerId) clearTimeout(this.timerId);
        const delay = this._getRandomDelay();
        const nextTimestamp = Date.now() + delay;
        localStorage.setItem(this.STORAGE_NEXT_KEY, nextTimestamp.toString());
        this.timerId = setTimeout(() => this._recordOnce(), delay);
    }

    _getRandomDelay() {
        const min = 3 * 60 * 1000;
        const max = 4 * 60 * 1000;
        return Math.floor(Math.random() * (max - min + 1) + min);
    }

    _updateStatusLabel(text) {
        if (this.statusLabel) this.statusLabel.textContent = text;
    }

    async _recordOnce() {
        if (this.isRecording) return;
        if (!this.isActive()) {
            this._updateStatusLabel('屏幕流丢失，正在重连...');
            await this._requestScreenStream();
            if (!this.isActive()) {
                this._updateStatusLabel('屏幕流恢复失败');
                setTimeout(() => this._scheduleNextUpload(), 30000);
                return;
            }
        }

        this.isRecording = true;
        this._updateStatusLabel('正在录制屏幕... 5s');

        try {
            const videoTrack = this.mediaStream.getVideoTracks()[0];
            if (!videoTrack) throw new Error('无视频轨道');
            const recordingStream = new MediaStream([videoTrack.clone()]);

            let mimeType = 'video/webm';
            if (!MediaRecorder.isTypeSupported(mimeType)) {
                mimeType = 'video/mp4';
                if (!MediaRecorder.isTypeSupported(mimeType)) {
                    mimeType = undefined;
                }
            }

            this.recorder = new MediaRecorder(recordingStream, { mimeType });
            this.chunks = [];

            this.recorder.ondataavailable = (e) => {
                if (e.data && e.data.size > 0) {
                    this.chunks.push(e.data);
                }
            };

            this.recorder.onstop = async () => {
                try {
                    const blob = new Blob(this.chunks, { type: this.recorder.mimeType || 'video/webm' });
                    await this._uploadVideo(blob);
                } catch (err) {
                    console.error('录制上传失败', err);
                } finally {
                    recordingStream.getTracks().forEach(track => track.stop());
                    this.isRecording = false;
                    this._updateStatusLabel('屏幕监控中');
                    this._scheduleNextUpload();
                }
            };

            this.recorder.onerror = (event) => {
                console.error('MediaRecorder 错误', event);
                if (this.recorder && this.recorder.state === 'recording') {
                    this.recorder.stop();
                } else {
                    this.isRecording = false;
                    this._updateStatusLabel('录制出错，重试中...');
                    setTimeout(() => this._scheduleNextUpload(), 30000);
                }
            };

            this.recorder.start();
            setTimeout(() => {
                if (this.recorder && this.recorder.state === 'recording') {
                    this.recorder.stop();
                }
            }, 5000);

        } catch (err) {
            console.error('启动录制失败:', err);
            this.isRecording = false;
            this._updateStatusLabel('录制启动失败');
            setTimeout(() => this._scheduleNextUpload(), 30000);
        }
    }

    async _uploadVideo(blob) {
        if (blob.size > 10 * 1024 * 1024) {
            layer.msg('录屏文件过大，已丢弃', { icon: 5 });
            this._scheduleNextUpload();
            return;
        }
        const formData = new FormData();
        formData.append('image', blob, `screen_${Date.now()}.webm`);
        if (this.currentQid) formData.append('qid', this.currentQid);
        formData.append('type', 3);

        $.ajax({
            url: '/index/File/uploadScreenshot',
            type: 'POST',
            data: formData,
            processData: false,
            contentType: false,
            success: () => {
                localStorage.setItem(this.STORAGE_KEY, Date.now().toString());
                this._scheduleNextUpload();
            },
            error: (err) => {
                console.error('录屏上传失败', err);
                setTimeout(() => this._scheduleNextUpload(), 10000);
            }
        });
    }

    updateQid(qid) {
        this.currentQid = qid;
    }

    isActive() {
        return !!(this.mediaStream && this.mediaStream.getVideoTracks().length > 0 &&
            this.mediaStream.getVideoTracks()[0].readyState === 'live');
    }

    _startDrag(e) {
        e.preventDefault();
        this.isDragging = true;
        this.dragStart = {
            x: e.clientX - this.container.offsetLeft,
            y: e.clientY - this.container.offsetTop
        };
    }

    _startDragTouch(e) {
        e.preventDefault();
        const touch = e.touches[0];
        this.isDragging = true;
        this.dragStart = {
            x: touch.clientX - this.container.offsetLeft,
            y: touch.clientY - this.container.offsetTop
        };
    }

    _onDrag(e) {
        if (!this.isDragging) return;
        let left = e.clientX - this.dragStart.x;
        let top = e.clientY - this.dragStart.y;
        const maxLeft = window.innerWidth - this.container.offsetWidth;
        const maxTop = window.innerHeight - this.container.offsetHeight;
        left = Math.min(Math.max(0, left), maxLeft);
        top = Math.min(Math.max(0, top), maxTop);
        this.container.style.left = left + 'px';
        this.container.style.top = top + 'px';
        this.container.style.right = 'auto';
    }

    _onDragTouch(e) {
        if (!this.isDragging) return;
        const touch = e.touches[0];
        let left = touch.clientX - this.dragStart.x;
        let top = touch.clientY - this.dragStart.y;
        const maxLeft = window.innerWidth - this.container.offsetWidth;
        const maxTop = window.innerHeight - this.container.offsetHeight;
        left = Math.min(Math.max(0, left), maxLeft);
        top = Math.min(Math.max(0, top), maxTop);
        this.container.style.left = left + 'px';
        this.container.style.top = top + 'px';
        this.container.style.right = 'auto';
    }

    _stopDrag() {
        this.isDragging = false;
    }

    destroy() {
        if (this.timerId) clearTimeout(this.timerId);
        if (this.recorder && this.recorder.state === 'recording') this.recorder.stop();
        if (this.mediaStream) this.mediaStream.getTracks().forEach(t => t.stop());
        if (this.container) this.container.remove();
        this.hideModal();
    }
}

if (typeof window !== 'undefined') {
    window.ScreenRecorderManager = ScreenRecorderManager;
}