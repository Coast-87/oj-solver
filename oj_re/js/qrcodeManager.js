class QRCodeManager {
    constructor(options = {}) {
        this.container = null;
        this.qrCodeElement = null;
        this.qrCodeInstance = null;
        this.isDragging = false;
        this.dragStartPos = { x: 0, y: 0 };
        this.options = {
            width: 200,
            height: 260,
            zIndex: 9999,
            backgroundColor: '#ffffff',
            borderColor: '#e8e8e8',
            ...options
        };
        console.log(this.options)
    }

    init(left = 20, top = 20) {
        this._createContainer();
        this.setPosition(left, top);
        this._setupDrag();
    }

    _createContainer() {
        const oldContainer = document.getElementById('qrcode-container');
        if (oldContainer) oldContainer.remove();

        this.container = document.createElement('div');
        this.container.id = 'qrcode-container';
        Object.assign(this.container.style, {
            position: 'fixed',
            width: this.options.width + 'px',
            height: this.options.height + 'px',
            zIndex: this.options.zIndex,
            background: this.options.backgroundColor,
            borderRadius: '8px',
            boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            padding: '10px',
            boxSizing: 'border-box',
            border: `1px solid ${this.options.borderColor}`,
            cursor: 'move',
            fontFamily: "'Microsoft YaHei', 'PingFang SC', sans-serif"
        });

        this.qrCodeElement = document.createElement('div');
        this.qrCodeElement.id = 'qrcode';

        const labelContainer = document.createElement('div');
        labelContainer.style.textAlign = 'center';
        labelContainer.style.marginTop = '8px';
        const line1 = document.createElement('div');
        line1.textContent = '手机第二摄像头监考二维码';
        line1.style.fontSize = '13px';
        const line2 = document.createElement('div');
        line2.textContent = '（若无意中关闭手机摄像头，可扫描此二维码重新进入）';
        line2.style.fontSize = '12px';
        line2.style.color = '#666';
        labelContainer.appendChild(line1);
        labelContainer.appendChild(line2);

        this.container.appendChild(this.qrCodeElement);
        this.container.appendChild(labelContainer);
        document.body.appendChild(this.container);
    }

    _setupDrag() {
        if (!this.container) return;
        this.container.addEventListener('mousedown', this._startDrag.bind(this));
        document.addEventListener('mousemove', this._handleDrag.bind(this));
        document.addEventListener('mouseup', this._stopDrag.bind(this));
    }

    _startDrag(e) {
        this.isDragging = true;
        this.dragStartPos = {
            x: e.clientX - this.container.offsetLeft,
            y: e.clientY - this.container.offsetTop
        };
    }

    _handleDrag(e) {
        if (!this.isDragging) return;
        let left = e.clientX - this.dragStartPos.x;
        let top = e.clientY - this.dragStartPos.y;
        const maxLeft = window.innerWidth - this.container.offsetWidth;
        const maxTop = window.innerHeight - this.container.offsetHeight;
        left = Math.min(Math.max(0, left), maxLeft);
        top = Math.min(Math.max(0, top), maxTop);
        this.container.style.left = left + 'px';
        this.container.style.top = top + 'px';
        this.container.style.right = 'auto';
    }

    _stopDrag() { this.isDragging = false; }

    setPosition(left, top) {
        if (this.container) {
            this.container.style.left = left + 'px';
            this.container.style.top = top + 'px';
            this.container.style.right = 'auto';
        }
    }

    generate(text) {
        if (!this.qrCodeElement) return;
        this.qrCodeElement.innerHTML = '';
        this.qrCodeInstance = new QRCode(this.qrCodeElement, {
            text: text,
            width: 160,
            height: 160,
            colorDark: "#000000",
            colorLight: "#ffffff",
            correctLevel: QRCode.CorrectLevel.H
        });
    }

    update(text) {
        if (this.qrCodeInstance) {
            this.qrCodeElement.innerHTML = '';
            this.generate(text);
        } else {
            this.generate(text);
        }
    }

    toggle(show = true) {
        if (this.container) this.container.style.display = show ? 'flex' : 'none';
    }
    show() { this.toggle(true); }
    hide() { this.toggle(false); }

    destroy() {
        if (this.container) this.container.remove();
        this.container = null;
        this.qrCodeElement = null;
        this.qrCodeInstance = null;
    }
}

if (typeof window !== 'undefined') {
    window.QRCodeManager = QRCodeManager;
}