// camera.js - 融合 A 套 UI + B 套定时调度
class CameraManager {
    constructor() {
        this.videoElement = null;
        this.container = null;
        this.mediaStream = null;
        this.isDragging = false;
        this.dragStartPos = { x: 0, y: 0 };
        this.cameraActive = false;
        this.cameraReady = false;
        this.cameraModal = document.getElementById('cameraModal');
        this.successModal = document.getElementById('successModal');
        this.currentQid = null;
        // 定时调度相关
        this.captureTimerId = null;
        this.STORAGE_NEXT_KEY = 'camera_next_capture';
        this._bindModalEvents();
    }

    _bindModalEvents() {
        document.querySelectorAll('.close-modal').forEach(btn => {
            btn.addEventListener('click', () => this.hideModal());
        });
        document.getElementById('restartCameraBtnModal')?.addEventListener('click', () => {
            this.restartCamera();
        });
    }

    showModal(type = 'warning') {
        if (type === 'warning' && this.cameraModal) this.cameraModal.style.display = 'flex';
        else if (type === 'success' && this.successModal) this.successModal.style.display = 'flex';
    }

    hideModal() {
        if (this.cameraModal) this.cameraModal.style.display = 'none';
        if (this.successModal) this.successModal.style.display = 'none';
    }

    showCameraWarning() { this.showModal('warning'); }
    showRestartSuccess() { this.showModal('success'); }

    init() {
        this.container = document.createElement('div');
        this.container.id = 'camera-container';
        Object.assign(this.container.style, {
            position: 'fixed',
            width: '200px',
            height: '124px',
            right: '20px',
            top: '20px',
            borderRadius: '8px',
            boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
            overflow: 'hidden',
            zIndex: 9999,
            cursor: 'move',
            backgroundColor: '#000'
        });

        this.videoElement = document.createElement('video');
        this.videoElement.setAttribute('playsinline', true);
        this.videoElement.style.width = '100%';
        this.videoElement.style.height = '100%';
        this.videoElement.style.objectFit = 'cover';

        this.container.addEventListener('mousedown', this._startDrag.bind(this));
        document.addEventListener('mousemove', this._handleDrag.bind(this));
        document.addEventListener('mouseup', this._stopDrag.bind(this));

        this.container.appendChild(this.videoElement);
        document.body.appendChild(this.container);

        navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" }
        }).then(stream => {
            this.mediaStream = stream;
            this.videoElement.srcObject = stream;
            this.videoElement.play();
            this.cameraActive = true;
            const onCanPlay = () => {
                if (this.videoElement.videoWidth > 0) {
                    this.cameraReady = true;
                    this.videoElement.removeEventListener('canplay', onCanPlay);
                    this._startSchedulerFromStoredTime();
                }
            };
            this.videoElement.addEventListener('canplay', onCanPlay);
            setTimeout(() => {
                if (!this.cameraReady && this.cameraActive) {
                    this.cameraReady = true;
                    this._startSchedulerFromStoredTime();
                }
            }, 3000);

            stream.getTracks().forEach(track => {
                track.onended = () => {
                    this.cameraActive = false;
                    this.cameraReady = false;
                    this.showCameraWarning();
                };
            });
        }).catch(error => {
            console.error('摄像头访问失败:', error);
            this.cameraActive = false;
            this.cameraReady = false;
            this.showCameraWarning();
        });
    }

    // ===== 定时调度（B 套） =====
    _startSchedulerFromStoredTime() {
        if (this.captureTimerId) clearTimeout(this.captureTimerId);
        const storedNext = localStorage.getItem(this.STORAGE_NEXT_KEY);
        const now = Date.now();
        if (storedNext && !isNaN(parseInt(storedNext))) {
            const nextTimestamp = parseInt(storedNext);
            let delay = nextTimestamp - now;
            if (delay <= 0) {
                this._captureOnce();
                return;
            } else {
                this.captureTimerId = setTimeout(() => this._captureOnce(), delay);
                return;
            }
        }
        this._scheduleNextCapture();
    }

    _scheduleNextCapture() {
        if (this.captureTimerId) {
            clearTimeout(this.captureTimerId);
            this.captureTimerId = null;
        }

        const delay = this._getRandomDelay();
        const nextTimestamp = Date.now() + delay;

        localStorage.setItem(this.STORAGE_NEXT_KEY, nextTimestamp.toString());

        this.captureTimerId = setTimeout(() => {
            this.captureTimerId = null;
            this._captureOnce();
        }, delay);
    }

    _getRandomDelay() {
        const min = 2 * 60 * 1000;
        const max = 3 * 60 * 1000;
        return Math.floor(Math.random() * (max - min + 1) + min);
    }

    _captureOnce() {
        this.captureTimerId = null;
        if (!this.cameraActive || !this.cameraReady) {
            if (!this.cameraActive) {
                this.restartCamera().then(success => {
                    if (success) this._captureOnce();
                    else this._scheduleNextCapture();
                }).catch(() => this._scheduleNextCapture());
            } else {
                this._scheduleNextCapture();
            }
            return;
        }
        this.captureAndUpload({ type: 1 }, () => {
            this._scheduleNextCapture();
        });
    }

    // ===== 截图上传 =====
    captureAndUpload(params, callback) {
        if (!this.cameraActive || !this.videoElement || !this.videoElement.videoWidth) {
            if (callback) callback();
            return;
        }
        const canvas = document.createElement('canvas');
        const scaleFactor = 0.5;
        canvas.width = this.videoElement.videoWidth * scaleFactor;
        canvas.height = this.videoElement.videoHeight * scaleFactor;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(this.videoElement, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(blob => {
            this._compressImage(blob, 0.3, (compressedBlob) => {
                if (compressedBlob.size > 10 * 1024) {
                    this._compressImage(compressedBlob, 0.1, (finalBlob) => {
                        this._upload(finalBlob, params);
                    });
                } else {
                    this._upload(compressedBlob, params);
                }
                if (typeof callback === 'function') callback();
            });
        }, 'image/jpeg', 0.7);
    }

    _compressImage(blob, quality, callback) {
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            canvas.width = img.width * 0.8;
            canvas.height = img.height * 0.8;
            const ctx = canvas.getContext('2d');
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            canvas.toBlob(resultBlob => {
                callback(resultBlob || blob);
            }, 'image/jpeg', quality);
        };
        img.src = URL.createObjectURL(blob);
    }

    _upload(blob, params) {
        const formData = new FormData();
        formData.append('image', blob, `screenshot_${Date.now()}.jpg`);
        const qid = (params && params.qid) ? params.qid : this.currentQid;
        if (qid) formData.append('qid', qid);
        const type = (params && params.type) ? params.type : 1;
        formData.append('type', type);
        $.ajax({
            url: '/index/File/uploadScreenshot',
            type: 'POST',
            data: formData,
            processData: false,
            contentType: false,
            success: () => console.log(`[摄像头] 截图上传成功, qid=${qid}`),
            error: (err) => console.error(`[摄像头] 截图上传失败:`, err)
        });
    }

    // ===== 其他方法 =====
    isCameraActive() {
        return this.cameraActive && this.cameraReady;
    }

    updateQid(qid) {
        this.currentQid = qid;
    }

    setPosition(left, top) {
        if (this.container) {
            this.container.style.left = left + 'px';
            this.container.style.top = top + 'px';
            this.container.style.right = 'auto';
        }
    }

    restartCamera() {
        return navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" }
        }).then(stream => {
            if (this.mediaStream) this.mediaStream.getTracks().forEach(track => track.stop());
            this.mediaStream = stream;
            this.videoElement.srcObject = stream;
            this.videoElement.play();
            this.cameraActive = true;
            return new Promise((resolve) => {
                const onCanPlay = () => {
                    if (this.videoElement.videoWidth > 0) {
                        this.cameraReady = true;
                        this.videoElement.removeEventListener('canplay', onCanPlay);
                        resolve(true);
                    }
                };
                this.videoElement.addEventListener('canplay', onCanPlay);
                setTimeout(() => {
                    this.videoElement.removeEventListener('canplay', onCanPlay);
                    if (!this.cameraReady) {
                        this.cameraReady = true;
                        resolve(true);
                    }
                }, 3000);
            }).then(() => {
                stream.getTracks().forEach(track => {
                    track.onended = () => {
                        this.cameraActive = false;
                        this.cameraReady = false;
                        this.showCameraWarning();
                    };
                });
                this.showRestartSuccess();
                if (this.captureTimerId) clearTimeout(this.captureTimerId);
                this._startSchedulerFromStoredTime();
                return true;
            });
        }).catch(error => {
            console.error('摄像头重启失败:', error);
            layer.msg('摄像头重启失败:' + error);
            this.cameraActive = false;
            this.cameraReady = false;
            this.showCameraWarning();
            return false;
        });
    }

    _startDrag(e) {
        this.isDragging = true;
        this.dragStartPos = { x: e.clientX - this.container.offsetLeft, y: e.clientY - this.container.offsetTop };
    }

    _handleDrag(e) {
        if (!this.isDragging) return;
        const newX = e.clientX - this.dragStartPos.x;
        const newY = e.clientY - this.dragStartPos.y;
        const maxX = window.innerWidth - this.container.offsetWidth;
        const maxY = window.innerHeight - this.container.offsetHeight;
        this.container.style.left = `${Math.max(0, Math.min(newX, maxX))}px`;
        this.container.style.top = `${Math.max(0, Math.min(newY, maxY))}px`;
        this.container.style.right = 'auto';
    }

    _stopDrag() { this.isDragging = false; }

    cleanup() {
        if (this.captureTimerId) clearTimeout(this.captureTimerId);
        if (this.mediaStream) this.mediaStream.getTracks().forEach(track => track.stop());
        if (this.container) this.container.remove();
        localStorage.removeItem(this.STORAGE_NEXT_KEY);
    }
}

if (typeof window !== 'undefined') {
    window.CameraManager = CameraManager;
}