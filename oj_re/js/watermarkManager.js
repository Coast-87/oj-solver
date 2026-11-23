class WatermarkManager {
    constructor() {
        // 创建水印容器 - 延迟到 DOM 就绪
        this.container = null;
        this.defaultSettings = {
            watermark_txt: '机密文档 · 禁止外传',
            watermark_color: '#aaaaaa',
            watermark_alpha: 0.3,
            watermark_fontsize: '18px',
            watermark_angle: -15,
            watermark_density: 'medium'
        };

        // 等待 DOM 就绪后初始化
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => {
                this._initContainer();
                this._applyStyles();
            });
        } else {
            this._initContainer();
            this._applyStyles();
        }
    }

    // 初始化容器
    _initContainer() {
        this.container = document.getElementById('watermark-container');
        if (!this.container) {
            this.container = document.createElement('div');
            this.container.id = 'watermark-container';
            document.body.appendChild(this.container);
        }
    }

    // 应用容器样式
    _applyStyles() {
        if (!this.container) return;
        Object.assign(this.container.style, {
            position: 'fixed',
            top: '0',
            left: '0',
            width: '100%',
            height: '100%',
            pointerEvents: 'none',
            zIndex: '1000',
            overflow: 'hidden'
        });
    }

    // 生成水印
    generate(txt = this.defaultSettings.watermark_txt, options = {}) {
        if (!this.container) {
            this._initContainer();
            this._applyStyles();
        }

        const settings = {
            ...this.defaultSettings,
            ...options,
            watermark_txt: txt || this.defaultSettings.watermark_txt
        };

        this.container.innerHTML = '';

        let xSpace, ySpace;
        switch (settings.watermark_density) {
            case 'low':
                xSpace = 320;
                ySpace = 170;
                break;
            case 'high':
                xSpace = 210;
                ySpace = 115;
                break;
            default:
                xSpace = 270;
                ySpace = 145;
        }

        const pageWidth = Math.max(
            document.documentElement.scrollWidth,
            document.documentElement.clientWidth
        );
        const pageHeight = Math.max(
            document.documentElement.scrollHeight,
            document.documentElement.clientHeight
        );

        const watermarkCols = Math.ceil(pageWidth / xSpace) + 2;
        const watermarkRows = Math.ceil(pageHeight / ySpace) + 2;

        for (let i = 0; i < watermarkRows; i++) {
            for (let j = 0; j < watermarkCols; j++) {
                const watermarkDiv = document.createElement('div');
                const x = (j - 1) * xSpace;
                // 奇偶交错：偶数列正常，奇数列向上偏移半行
                const y = pageHeight - (i * ySpace) - (j % 2 === 0 ? 0 : ySpace / 2);

                Object.assign(watermarkDiv.style, {
                    position: 'absolute',
                    left: `${x}px`,
                    top: `${y}px`,
                    transform: `rotate(${settings.watermark_angle}deg)`,
                    transformOrigin: 'center center',
                    fontSize: settings.watermark_fontsize,
                    color: settings.watermark_color,
                    opacity: settings.watermark_alpha,
                    whiteSpace: 'nowrap',
                    pointerEvents: 'none',
                    userSelect: 'none',
                    zIndex: '1001'
                });

                watermarkDiv.textContent = settings.watermark_txt;
                this.container.appendChild(watermarkDiv);
            }
        }
    }

    // 处理窗口大小变化
    _handleResize(settings) {
        this.generate(settings.watermark_txt, settings);
    }

    // 移除水印
    remove() {
        if (this.container) {
            this.container.innerHTML = '';
        }
    }

    // 更新水印
    update(txt, options) {
        this.generate(txt, options);
    }
}

if (typeof window !== 'undefined') {
    window.watermarkManager = new WatermarkManager();
}