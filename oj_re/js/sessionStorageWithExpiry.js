var sessionStorageManager = {
    set: function(key, data, time) {
        var item = {
            data: data,
            expiry: Date.now() + time * 1000
        };
        sessionStorage.setItem(key, JSON.stringify(item));
    },

    get: function(key) {
        var itemStr = sessionStorage.getItem(key);
        if (!itemStr) return null;
        var item = JSON.parse(itemStr);
        if (Date.now() > item.expiry) {
            sessionStorage.removeItem(key);
            return null;
        }
        return item.data;
    },

    clean: function() {
        for (var i = 0; i < sessionStorage.length; i++) {
            var key = sessionStorage.key(i);
            try {
                var item = JSON.parse(sessionStorage.getItem(key));
                if (item && item.expiry && Date.now() > item.expiry) {
                    sessionStorage.removeItem(key);
                }
            } catch (e) {
                // 忽略非JSON格式数据
            }
        }
    }
};