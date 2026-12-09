// Durable config facade. App modules call this instead of monkey-patching Storage.
(function () {
    var schema = window.AppConfigSchema || { keys: [] };
    var durable = new Set(schema.keys || []);
    var nativeOwned = new Set(schema.nativeOwnedKeys || []);
    var hydrated = false;
    var pending = {};
    var flushTimer = null;
    var flushPromise = null;
    var status = { state: 'idle', pending: 0, error: null };
    var nativeStorage = window.shell.accountStorage;

    function emitStatus(nextState, error) {
        status = {
            state: nextState,
            pending: Object.keys(pending).length,
            error: error || null,
        };
        document.dispatchEvent(new CustomEvent('fund-tracker-storage-status', {
            detail: Object.assign({}, status),
        }));
    }

    function getItem(key) {
        if (!hydrated && durable.has(String(key))) return null;
        return nativeStorage.getItem(String(key));
    }
    function setItem(key, value) {
        if (!hydrated && durable.has(String(key))) throw new Error('当前账户配置尚未就绪');
        var normalized = String(value);
        nativeStorage.setItem(String(key), normalized);
        if (durable.has(String(key)) && !nativeOwned.has(String(key))) schedulePatch(String(key), normalized);
    }
    function removeItem(key) {
        if (!hydrated && durable.has(String(key))) throw new Error('当前账户配置尚未就绪');
        nativeStorage.removeItem(String(key));
        if (durable.has(String(key)) && !nativeOwned.has(String(key))) schedulePatch(String(key), null);
    }
    function schedulePatch(key, value) {
        pending[key] = value;
        emitStatus('unsaved');
        if (flushTimer) return;
        flushTimer = setTimeout(function () {
            flush().catch(function () {});
        }, 150);
    }
    function flush() {
        if (flushTimer) clearTimeout(flushTimer);
        flushTimer = null;
        if (flushPromise) return flushPromise.then(flush);
        var payload = pending;
        if (!Object.keys(payload).length) return Promise.resolve();
        pending = {};
        if (!window.shell || !window.shell.configStorage || typeof window.shell.configStorage.patch !== 'function') {
            emitStatus('saved');
            return Promise.resolve();
        }
        emitStatus('saving');
        flushPromise = Promise.resolve().then(function () {
            return window.shell.configStorage.patch(payload);
        }).then(function () {
            emitStatus(Object.keys(pending).length ? 'unsaved' : 'saved');
        }).catch(function (error) {
            Object.keys(payload).forEach(function (key) {
                if (!Object.prototype.hasOwnProperty.call(pending, key)) pending[key] = payload[key];
            });
            emitStatus('error', error && error.message ? error.message : String(error));
            console.warn('[fund-tracker] config write failed', error && error.message ? error.message : error);
            throw error;
        }).finally(function () {
            flushPromise = null;
        });
        return flushPromise.then(function () { if (Object.keys(pending).length) return flush(); });
    }
    function hydrate() {
        return window.shell.configStorage.load().then(function (snapshot) {
            // 仅从已验证会话的服务端快照恢复。无归属旧键保留在原位，不自动认领。
            if (!snapshot || snapshot.configError || !snapshot.data || typeof snapshot.data !== 'object' || Array.isArray(snapshot.data)) {
                throw new Error('无法读取当前账户配置');
            }
            var data = snapshot.data;
            durable.forEach(function (key) {
                if (Object.prototype.hasOwnProperty.call(data, key) && data[key] != null) {
                    nativeStorage.setItem(key, String(data[key]));
                } else nativeStorage.removeItem(key);
            });
            hydrated = true;
        }).catch(function (error) {
            emitStatus('error', error && error.message ? error.message : String(error));
            throw error;
        });
    }

    function commit(changes) {
        if (!hydrated) return Promise.reject(new Error('当前账户配置尚未就绪'));
        var payload = Object.assign({}, changes || {});
        var apply = function () {
            Object.keys(payload).forEach(function (key) {
                if (payload[key] === null) nativeStorage.removeItem(key);
                else nativeStorage.setItem(key, String(payload[key]));
            });
            emitStatus('saved');
        };
        return flush().then(function () {
            if (!window.shell || !window.shell.configStorage || typeof window.shell.configStorage.patch !== 'function') {
                apply();
                return;
            }
            emitStatus('saving');
            return Promise.resolve().then(function () {
                return window.shell.configStorage.patch(payload);
            }).then(apply).catch(function (error) {
                Object.keys(payload).forEach(function (key) {
                    if (!Object.prototype.hasOwnProperty.call(pending, key)) pending[key] = payload[key];
                });
                emitStatus('error', error && error.message ? error.message : String(error));
                throw error;
            });
        });
    }

    window.AppStorage = { commit: commit, flush: flush, getStatus: function () { return Object.assign({}, status); }, getConfigPath: function () {
        return window.shell && typeof window.shell.getConfigPath === 'function' ? window.shell.getConfigPath() : Promise.resolve(null);
    }, getItem: getItem, hydrate: hydrate, removeItem: removeItem, setItem: setItem };
    window.addEventListener('beforeunload', function () { flush().catch(function () {}); });
})();
