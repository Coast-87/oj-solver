// common.js - 公共 AJAX 函数
(function() {
    'use strict';

    // ========== 基础请求函数 ==========
    function request(options) {
        return new Promise((resolve, reject) => {
            const defaultOptions = {
                url: '',
                method: 'POST',
                data: null,
                dataType: 'json',
                contentType: 'application/x-www-form-urlencoded',
                timeout: 30000,
                loading: true,
                loadingText: '加载中...',
                showError: true
            };

            const config = Object.assign({}, defaultOptions, options);

            // 处理数据格式
            let sendData = config.data;
            if (config.method.toUpperCase() === 'POST') {
                if (config.contentType === 'application/json') {
                    sendData = JSON.stringify(config.data);
                } else if (config.data && typeof config.data === 'object') {
                    sendData = $.param(config.data);
                }
            } else {
                sendData = config.data;
            }

            // Loading 提示
            let loadingIndex = null;
            if (config.loading) {
                loadingIndex = layer.load(0, { shade: 0.3, content: config.loadingText });
            }

            $.ajax({
                url: config.url,
                type: config.method,
                data: sendData,
                dataType: config.dataType,
                contentType: config.contentType,
                timeout: config.timeout,
                processData: config.processData !== undefined ? config.processData : true,
                success: function(res) {
                    if (loadingIndex) layer.close(loadingIndex);
                    resolve(res);
                },
                error: function(xhr, status, error) {
                    if (loadingIndex) layer.close(loadingIndex);
                    const errMsg = getErrorMessage(xhr, status, error);
                    if (config.showError) {
                        layer.msg(errMsg, { icon: 5, time: 3000 });
                    }
                    reject({ xhr, status, error, message: errMsg });
                }
            });
        });
    }

    // ========== 错误信息解析 ==========
    function getErrorMessage(xhr, status, error) {
        if (xhr.status === 0) return '网络连接失败，请检查网络';
        if (xhr.status === 404) return '请求地址不存在';
        if (xhr.status === 500) return '服务器内部错误';
        if (status === 'timeout') return '请求超时，请重试';
        if (status === 'parsererror') return '数据解析失败';
        if (xhr.responseJSON && xhr.responseJSON.msg) return xhr.responseJSON.msg;
        return error || '请求失败，请重试';
    }

    // ========== 便捷方法 ==========
    function get(url, data, options = {}) {
        return request({
            url: url,
            method: 'GET',
            data: data,
            ...options
        });
    }

    function post(url, data, options = {}) {
        return request({
            url: url,
            method: 'POST',
            data: data,
            ...options
        });
    }

    function postJSON(url, data, options = {}) {
        return request({
            url: url,
            method: 'POST',
            data: data,
            contentType: 'application/json',
            ...options
        });
    }

    function uploadFile(url, formData, options = {}) {
        return request({
            url: url,
            method: 'POST',
            data: formData,
            processData: false,
            contentType: false,
            ...options
        });
    }

    // ========== 导出到全局 ==========
    window.ajax = {
        request: request,
        get: get,
        post: post,
        postJSON: postJSON,
        upload: uploadFile
    };

    console.log('[common.js] 公共 AJAX 函数已加载，使用 window.ajax.xxx 调用');
})();